import { compileCanvas } from './canvas-compiler.ts'
import type { CanvasCommand, CanvasNode, ControlCanvas } from './control-canvas.ts'
import { compileDraft } from './direct-draft.ts'
import type { ControlSchema } from './direct-program.ts'

const motions = {
  STAND: ['站稳', 'stand'],
  FORWARD: ['前进', 'forward'],
  BACK: ['后退', 'custom'],
  LEFT_STEP: ['左移', 'sidestep'],
  RIGHT_STEP: ['右移', 'custom'],
  LEFT_TURN: ['左转', 'turn'],
  RIGHT_TURN: ['右转', 'custom'],
} as const

/** 草稿回执跨过了通信边界。只认纯数值的单轴窗口，再经原有具名动作校验器核对整条程序。 */
function readWindows(program: string) {
  if (typeof program !== 'string' || program.length > 4096) throw Error('DIRECT_DRAFT_INVALID')
  const lines = program.trim().split(/\r?\n/)
  if (lines.length > 8) throw Error('DIRECT_DRAFT_LIMIT')
  const windows = lines.map(line => {
    const m = /^policy\(([^()]*)\)$/.exec(line.trim())
    const args = m?.[1]?.split(',').map(s => s.trim())
    if (!args || args.length !== 4 || !args.every(s => /^-?(?:0|[1-9]\d*)(?:\.\d{1,3})?$/.test(s)))
      throw Error('DIRECT_DRAFT_INVALID')
    const [seconds, vx, vy, yaw] = args.map(Number) as [number, number, number, number]
    const moving = [vx, vy, yaw].filter(v => v !== 0)
    if (moving.length > 1) throw Error('DIRECT_DRAFT_INVALID')
    const key = vx ? (vx > 0 ? 'FORWARD' : 'BACK')
      : vy ? (vy > 0 ? 'LEFT_STEP' : 'RIGHT_STEP')
      : yaw ? (yaw > 0 ? 'LEFT_TURN' : 'RIGHT_TURN') : 'STAND'
    const [label, preset] = motions[key]
    return { label, preset, command: { seconds, vx, vy, yaw },
      named: key + '(' + seconds + ',' + Math.abs(moving[0] ?? 0) + ')' }
  })
  const schema: ControlSchema = {
    home: [], joints: [], gripper: false,
    profile: { planner: 'session', policy: { provider: 'preview', modelId: 'policy', revision: '' } },
  }
  const { lastProgram } = compileDraft(windows.map(w => w.named).join('\n'), schema)
  return { windows, lastProgram }
}

/** 将一条已核对的程序投影到当前机器人，不加载策略、不启动控制，不改其他机器人的图。 */
export function projectSkillPlan(canvas: ControlCanvas, robotId: string, program: string): ControlCanvas {
  const built = compileCanvas(canvas)
  const lane = built.lanes.find(l => l.robot.id === robotId)
  if (built.issues.length || !lane?.s2 || !lane.policy || lane.s0.length !== 1 ||
      (lane.robot.config.robot && lane.robot.config.robot !== 'unitree_g1'))
    throw Error('DIRECT_DRAFT_TARGET: 请连接 G1、行走策略、S2 和单个 S0。')
  const { windows, lastProgram } = readWindows(program)
  const s0 = lane.s0[0]!, s2 = lane.s2
  const remove = new Set(lane.s1.map(n => n.id))
  const first = lane.s1[0] ?? s0
  const shared = canvas.edges.some(e => e.from === s2.id && e.to !== first.id)
  const nodes = canvas.nodes.filter(n => !remove.has(n.id)).map(n => n === s0
    ? { ...n, config: { repeat: 1, program: lastProgram.split('\n').at(-1)! } }
    : n)
  const edges = canvas.edges.filter(e => !remove.has(e.from) && !remove.has(e.to) &&
    !(e.from === s2.id && e.to === s0.id))
  const used = new Set([...canvas.nodes, ...canvas.edges].map(x => x.id))
  let serial = 0
  const fresh = (prefix: string) => {
    let id: string
    do { id = prefix + '-plan-' + (++serial) } while (used.has(id))
    used.add(id)
    return id
  }
  const connect = (from: string, to: string) => edges.push({ id: fresh('edge'), from, to })
  const head = { ...s2, config: { ...structuredClone(s2.config), focus: '' } }
  if (shared) {
    head.id = fresh('s2')
    for (const e of canvas.edges) if (e.to === s2.id) connect(e.from, head.id)
  } else nodes[nodes.indexOf(s2)] = head

  const additions: CanvasNode[] = shared ? [head] : []
  let previous = head.id
  for (const w of windows.slice(0, -1)) {
    const id = fresh('s1')
    additions.push({
      id, kind: 's1', x: 0, y: 0, label: w.label,
      config: { preset: w.preset, commands: [w.command], repeat: 1 },
    })
    connect(previous, id)
    previous = id
  }
  connect(previous, s0.id)
  if (nodes.length + additions.length > 64 || edges.length > 128)
    throw Error('DIRECT_DRAFT_CAPACITY: 新技能超出画布容量，请减少技能或连线。')

  // 避开所有保留节点，在 S0 左侧寻找一整行空位，不挪动其他机器人。
  const left = Math.max(-100000, s0.x - additions.length * 232)
  const offset = s0.y > 0 ? -134 : 134
  let y = s0.y
  while (nodes.some(n => n.x > left - 206 && n.x < left + (additions.length - 1) * 232 + 206 &&
                         Math.abs(n.y - y) < 118)) y += offset
  additions.forEach((n, i) => nodes.push({ ...n, x: left + i * 232, y }))
  const result = { ...canvas, nodes, edges }
  const check = compileCanvas(result)
  if (check.issues.length || check.lanes.find(l => l.robot.id === robotId)?.program !== lastProgram)
    throw Error('DIRECT_DRAFT_INVALID')
  return result
}

type ServoInput = { x: number | null; area: number; targetArea: number; command: CanvasCommand }
type ServoResult = { command: CanvasCommand; mode: 'hold' | 'align' | 'track' | 'arrived' }

/** 图像右为正，机器人左转为正。只对向前直行窗口施加反馈，不累计历史修正。 */
export function servoStep(input: ServoInput): ServoResult {
  const { x, area, targetArea, command } = input
  const validTime = Number.isFinite(command?.seconds) && command.seconds >= 0.02 && command.seconds <= 10
  const stop = { seconds: validTime ? command.seconds : 0.02, vx: 0, vy: 0, yaw: 0 }
  if (!validTime || ![command.vx, command.vy, command.yaw].every(v => Number.isFinite(v) && Math.abs(v) <= 1) ||
      x === null || !Number.isFinite(x) || Math.abs(x) > 1 ||
      ![area, targetArea].every(v => Number.isFinite(v) && v > 0 && v <= 1))
    return { command: stop, mode: 'hold' }
  if (command.vx <= 0 || command.vy !== 0 || command.yaw !== 0)
    return { command: { ...command }, mode: command.vx || command.vy || command.yaw ? 'track' : 'hold' }
  if (area >= targetArea) return { command: stop, mode: 'arrived' }
  const error = Math.abs(x)
  const yaw = error <= 0.05 ? 0 : -Math.sign(x) * Math.min(0.25, error * 0.6)
  if (error > 0.22) return { command: { ...stop, yaw }, mode: 'align' }
  const approach = Math.min(1, (1 - area / targetArea) * 3)
  return { command: { ...stop, vx: Math.min(command.vx, 0.22) * approach, yaw }, mode: 'track' }
}
