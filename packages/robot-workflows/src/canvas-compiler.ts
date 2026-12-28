import { CANVAS_KINDS } from './control-canvas.ts'
import type {
  CanvasBuild,
  CanvasConfig,
  CanvasCommand,
  CanvasIssue,
  CanvasKind,
  CanvasLane,
  CanvasNode,
  ControlCanvas,
} from './control-canvas.ts'
import { compileProgram, DIRECT_MAX_SECONDS, DIRECT_MAX_STEPS, type ControlSchema } from './direct-program.ts'

const labels: Record<CanvasKind, string> = {
  robot: '机器人',
  policy: '动作策略',
  vla: '视觉语言动作模型',
  wam: '世界动作模型',
  s2: 'S2 决策',
  s1: 'S1 技能',
  s0: 'S0 连续控制',
}
const targets: Record<CanvasKind, CanvasKind[]> = {
  robot: [],
  policy: ['s0'],
  vla: ['s2', 's0'],
  wam: ['s2'],
  s2: ['s1', 's0'],
  s1: ['s1', 's0'],
  s0: ['s0', 'robot'],
}

/** 预设只用于创建动作窗口。之后以当前画布中的命令为准，不在运行时覆盖用户编辑。 */
export const S1_PRESETS = ['stand', 'forward', 'turn', 'sidestep', 'custom'] as const

export function s1Commands(preset: string): CanvasCommand[] {
  const hold = { seconds: 1, vx: 0, vy: 0, yaw: 0 }
  if (preset === 'stand' || preset === 'custom') return [hold]
  let motion: CanvasCommand
  switch (preset) {
    case 'forward': motion = { ...hold, seconds: 2, vx: 0.2 }; break
    case 'turn': motion = { ...hold, seconds: 2, yaw: 0.25 }; break
    case 'sidestep': motion = { ...hold, seconds: 1.2, vy: 0.16 }; break
    default: throw Error('INVALID_SKILL')
  }
  return [{ ...hold, seconds: 0.8 }, motion, hold]
}

function defaultConfig(kind: CanvasKind, config: CanvasConfig): CanvasConfig {
  if (kind === 's1') {
    const preset = config.preset ?? (config.commands ? 'custom' : 'stand')
    return { preset, repeat: 1, commands: s1Commands(preset) }
  }
  if (kind === 's0') return { repeat: 1, commands: [{ seconds: 1, vx: 0.2, vy: 0, yaw: 0 }] }
  if (kind === 'robot') return {}
  return { source: kind === 'vla' || kind === 'policy' ? 'bound' : 'builtin' }
}

export function newCanvasNode(kind: CanvasKind, x: number, y: number, config: CanvasConfig = {}): CanvasNode {
  const defaults = defaultConfig(kind, config)
  const id =
    kind + '-' + Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16).padStart(8, '0')).join('')
  return { id, kind, x, y, label: labels[kind], config: { ...defaults, ...config } }
}

function issue(code: string, message: string, node?: CanvasNode): CanvasIssue {
  return node ? { code, nodeId: node.id, message: node.label + ' · ' + message } : { code, message }
}

type Chain = Pick<CanvasLane, 's1' | 's0' | 's2' | 'policy' | 'wam' | 'vla'>

// 编辑时可以先接任一端。预览时所有节点均须通往明确的机器人。
function inspect(canvas: ControlCanvas, candidate?: { from: string; to: string }): CanvasBuild {
  const issues: CanvasIssue[] = []
  const lanes: CanvasLane[] = []
  const invalid = (problem: CanvasIssue) => ({ issues: [problem], lanes: [] })
  if (canvas?.version !== 1 || !Array.isArray(canvas.nodes) || !Array.isArray(canvas.edges))
    return invalid(issue('INVALID_CANVAS', '画布格式错误，请检查版本、节点和连线。'))
  const nodes = new Map<string, CanvasNode>()
  const entities = new Set<string>()
  for (const node of canvas.nodes) {
    if (
      typeof node?.id !== 'string' ||
      !node.id.trim() ||
      !CANVAS_KINDS.includes(node.kind) ||
      typeof node.label !== 'string' ||
      !node.config ||
      typeof node.config !== 'object' ||
      Array.isArray(node.config)
    )
      return invalid(issue('INVALID_NODE', '请检查节点标识、类型、名称和配置。'))
    if (nodes.has(node.id)) return invalid(issue('DUPLICATE_NODE', '节点标识重复，请重新添加节点。', node))
    nodes.set(node.id, node)
    if (node.kind === 'robot' && !candidate) {
      const id = node.config.entityId
      if (id !== undefined && (typeof id !== 'string' || id !== id.trim()))
        return invalid(issue('INVALID_ENTITY', '请重新选择机器人实例。', node))
      if (entities.has(id ?? '')) issues.push(issue('DUPLICATE_ROBOT', '同一机器人只能绑定一条控制链。', node))
      entities.add(id ?? '')
    }
  }

  const incoming = new Map<string, Map<CanvasKind, CanvasNode>>()
  const outgoing = new Set<string>()
  const edgeIds = new Set<string>()
  for (const edge of candidate ? [...canvas.edges, candidate] : canvas.edges) {
    const from = nodes.get(edge?.from),
      to = nodes.get(edge?.to)
    if (!from || !to) return invalid(issue('MISSING_ENDPOINT', '连线缺少端点，请删除失效连线后重连。', from ?? to))
    if (
      edge !== candidate &&
      (!('id' in edge) || typeof edge.id !== 'string' || !edge.id.trim() || edgeIds.has(edge.id))
    )
      return invalid(issue('INVALID_EDGE_ID', '连线标识缺失或重复，请重新连接。', from))
    if ('id' in edge && typeof edge.id === 'string') edgeIds.add(edge.id)
    if (from === to) return invalid(issue('CYCLE', '不能连接自身形成环路。', from))
    if (!targets[from.kind].includes(to.kind))
      return invalid(issue('INVALID_EDGE', '不能直接连接到「' + to.label + '」，请检查方向和节点类型。', from))
    const inputs = incoming.get(to.id) ?? new Map<CanvasKind, CanvasNode>()
    if (inputs.has(from.kind))
      return invalid(issue('DUPLICATE_INPUT', '请只连接一个' + labels[from.kind] + '输入。', to))
    if ((from.kind === 's0' || from.kind === 's1') && outgoing.has(from.id))
      return invalid(issue('AMBIGUOUS_OUTPUT', '一个 ' + from.kind.toUpperCase() + ' 只能连接一个下游节点，请拆分控制链。', from))
    // S1 只能串行接入首段 S0。不能让另一条动作链或 S2 直接绕过同一输入端。
    if ((from.kind === 's1' && (inputs.has('s0') || inputs.has('s2'))) ||
        (inputs.has('s1') && (from.kind === 's0' || from.kind === 's2')))
      return invalid(issue('DUPLICATE_INPUT', 'S1 只接入控制链首段，请把 S2 接到最前面的 S1。', to))
    inputs.set(from.kind, from)
    incoming.set(to.id, inputs)
    outgoing.add(from.id)
  }

  // S1 编排动作窗口，S0 负责执行。两层各自按有向边排序，不按摆放坐标或添加时间。
  const visited = new Set<string>()
  for (const tail of canvas.nodes) {
    if (outgoing.has(tail.id)) continue
    if (tail.kind !== 'robot' && !candidate)
      issues.push(issue('ORPHAN', '节点未接入机器人，请连接下游节点或移除。', tail))
    if (tail.kind !== 'robot' && tail.kind !== 's0' && tail.kind !== 's1') continue
    let segment = tail.kind === 'robot' ? incoming.get(tail.id)?.get('s0') : tail
    if (!segment) {
      if (!candidate) issues.push(issue('MISSING_S0', '请连接一条 S0 控制链。', tail))
      continue
    }
    const chain: Chain = { s1: [], s0: [] }
    while (segment) {
      visited.add(segment.id)
      if (segment.kind === 's1') {
        if (chain.s2 && chain.s1.length === 0)
          return invalid(issue('CONFLICTING_SOURCE', 'S2 需连接第一个 S1，不能同时接到下游的 S0。', segment))
        chain.s1.push(segment)
      }
      else chain.s0.push(segment)
      const inputs = incoming.get(segment.id)
      const supervisor = inputs?.get('s2')
      const upstream = supervisor && incoming.get(supervisor.id)
      for (const source of [
        supervisor,
        inputs?.get('policy'),
        inputs?.get('vla'),
        upstream?.get('vla'),
        upstream?.get('wam'),
      ]) {
        if (!source || source.kind === 'robot' || source.kind === 's0' || source.kind === 's1') continue
        const prev = chain[source.kind]
        if (prev && prev !== source)
          return invalid(
            issue('CONFLICTING_SOURCE', '同一控制链绑定了不同的' + labels[source.kind] + '，请保留一个来源。', segment),
          )
        chain[source.kind] = source
      }
      segment = inputs?.get('s0') ?? inputs?.get('s1')
    }
    if (!candidate && tail.kind === 'robot') {
      chain.s1.reverse()
      chain.s0.reverse()
      const result = preview({ ...chain, robot: tail, program: '', steps: 0, durationS: 0 })
      if ('code' in result) issues.push(result)
      else lanes.push(result)
    }
  }
  // 每个 S1/S0 最多有一个动作前驱和一个后继。逆向遍历各尾端后，剩余动作必在环中。
  const cycle = canvas.nodes.find((n) => (n.kind === 's0' || n.kind === 's1') && !visited.has(n.id))
  if (cycle) issues.push(issue('CYCLE', cycle.kind.toUpperCase() + ' 存在环路，请断开回边并连接机器人。', cycle))
  if (!candidate && !entities.size) issues.push(issue('MISSING_ROBOT', '请添加机器人并连接 S0。'))
  return { lanes: issues.length ? [] : lanes, issues }
}

export function canConnect(canvas: ControlCanvas, from: string, to: string): boolean {
  return inspect(canvas, { from, to }).issues.length === 0
}

export function compileCanvas(canvas: ControlCanvas): CanvasBuild {
  return inspect(canvas)
}

// 编辑阶段只推导检查语法所需的关节名和姿态维度。实际能力、限位和绑定由 Host 重新检查。
function previewSchema(code: string, lane: CanvasLane): ControlSchema {
  const names = new Set<string>()
  let width = 0
  for (const line of code.split(/\r?\n/)) {
    const call = /^(move|shift|check|pose)\s*\((.*)\)$/.exec(line.trim().replace(/;$/, ''))
    if (!call) continue
    const [arg] = JSON.parse('[' + call[2] + ']')
    if (call[1] === 'pose' && Array.isArray(arg)) width = arg.length
    else if (typeof arg === 'string') names.add(arg)
  }
  const keys = [...names]
  const ref = (node?: CanvasNode) => node && { provider: 'preview', modelId: node.id, revision: '' }
  return {
    joints: Array.from({ length: Math.max(1, keys.length, width) }, (_, i) => ({ name: keys[i] ?? '', unit: 'rad' })),
    gripper: true,
    home: [],
    profile: { planner: 'local', policy: ref(lane.policy), vla: ref(lane.vla) },
  }
}

function preview(lane: CanvasLane): CanvasLane | CanvasIssue {
  const parts: string[] = []
  let size = 0
  const segments = [...lane.s1, ...lane.s0]
  for (const node of segments) {
    const { repeat = 1, commands, program = '' } = node.config
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 8)
      return issue('INVALID_REPEAT', '重复次数必须为 1 到 8 的整数。', node)
    if (node.kind === 's1') {
      const { preset } = node.config
      if (Object.keys(node.config).some(k => !['commands', 'repeat', 'preset'].includes(k)) ||
          (preset !== undefined && !S1_PRESETS.some(p => p === preset)))
        return issue('INVALID_SKILL', 'S1 只能配置技能预设、动作窗口和重复次数。', node)
      if (!Array.isArray(commands) || !commands.length)
        return issue('EMPTY_S1', '请为 S1 添加动作窗口。', node)
    }
    if (typeof program !== 'string') return issue('INVALID_PROGRAM', '请填写文本形式的 S0 程序。', node)
    let code = program
    if (!code.trim()) {
      if (!Array.isArray(commands) || !commands.length) return issue('EMPTY_S0', '请添加动作窗口或填写程序。', node)
      if (commands.length > DIRECT_MAX_STEPS) return issue('DIRECT_STEP_LIMIT', '每条控制链最多 32 步。', node)
      const lines: string[] = []
      for (const cmd of commands) {
        const args = [cmd?.seconds, cmd?.vx, cmd?.vy, cmd?.yaw]
        if (!args.every(Number.isFinite)) return issue('INVALID_COMMAND', '动作时长、速度和转向必须为有限数值。', node)
        if (node.kind === 's1' && Math.abs(cmd.seconds * 50 - Math.round(cmd.seconds * 50)) > 1e-6)
          return issue('INVALID_COMMAND', 'S1 时长必须是 0.02 秒的整数倍。', node)
        lines.push('policy(' + args.join(',') + ')')
      }
      code = lines.join('\n')
    }
    size += (code.length + 1) * repeat
    if (size > 4097) return issue('DIRECT_PROGRAM_SIZE', '每条控制链展开后最多 4096 字。', node)
    parts.push(Array<string>(repeat).fill(code).join('\n'))
  }
  lane.program = parts.join('\n')
  try {
    const schema = previewSchema(lane.program, lane)
    for (const [i, node] of segments.entries()) {
      const code = parts[i]!
      try {
        const steps = compileProgram(code, schema)
        lane.steps += steps.length
        lane.durationS += steps.reduce((sum, step) => sum + ('seconds' in step ? step.seconds : 0), 0)
      } catch (err) {
        const reason = err instanceof Error ? err.message : ''
        if (reason === 'DIRECT_POLICY_NOT_BOUND') return issue(reason, '请将动作策略连接到这条 S0 控制链。', node)
        if (reason === 'DIRECT_VLA_NOT_BOUND') return issue(reason, '请连接 VLA 到这条控制链或其 S2。', node)
        if (reason === 'DIRECT_STEP_LIMIT') return issue(reason, '每条控制链最多 32 步。', node)
        return issue('INVALID_PROGRAM', '请检查指令、参数范围和循环是否完整。' + reason, node)
      }
      if (lane.steps > DIRECT_MAX_STEPS) return issue('DIRECT_STEP_LIMIT', '每条控制链最多 32 步。', node)
      if (lane.durationS > DIRECT_MAX_SECONDS)
        return issue('DIRECT_TIME_LIMIT', '显式动作时长合计不能超过 90 秒。', node)
    }
  } catch {
    return issue('INVALID_PROGRAM', '请检查关节和姿态指令中的 JSON 参数。', lane.robot)
  }
  return lane
}
