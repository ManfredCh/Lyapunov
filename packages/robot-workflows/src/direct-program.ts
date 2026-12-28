/** S0 的受限动作语言。每一步用新的实测关节值求值，禁止执行任意脚本或读取宿主文件。 */
import type { BoundSource, ControlBinding, ControlRunReceipt, ControlSequence } from '../../sim-contract/src/control-sources.ts'
import type { CanvasSupervisor } from './control-canvas.ts'

export type ControlTarget = ControlBinding
export interface ControlJoint {
  name: string
  unit: 'rad' | 'm'
  range?: [number, number]
}
export interface RobotFeedback {
  basePose?: { x: number; y: number; yaw: number }
  frameId: string
  stepIndex: number
  simTime: number
  positions: number[]
  velocities?: number[]
  contacts?: number
}
export type ControlIdentity = BoundSource['identity']
export interface ControlProfile {
  /** 仅限用户显式启用的会话模型。秒数为墙钟时长，含推理和执行。 */
  mission?: { maxRounds: number; maxSeconds: number }
  program?: string
  planner: 'local' | 'session'
  supervisor?: CanvasSupervisor
  wam?: ControlSequence['wam']
  live?: ControlSequence['live']
  policy?: ControlIdentity
  vla?: ControlIdentity
  /** 仅显式选择时使用当前会话的多模态模型与指定相机，不把它标成训练过的 VLA 权重。 */
  vision?: { camera: string }
}
export interface ControlSchema {
  joints: ControlJoint[]
  gripper: boolean
  home: number[]
  profile: ControlProfile
}
export type Primitive =
  | { op: 'move' | 'shift'; joint: string; value: number }
  | { op: 'home' }
  | { op: 'pose'; values: number[] }
  | { op: 'grip'; width: number }
  | { op: 'tcp'; delta: [number, number, number] }
  | { op: 'wait'; seconds: number }
  | { op: 'policy'; seconds: number; command: number[] }
  | { op: 'vla'; seconds: number }
  | { op: 'check'; joint: string; value: number; tolerance: number }

export const DIRECT_MAX_STEPS = 32
export const DIRECT_MAX_DECISIONS = 8
export const DIRECT_MAX_SECONDS = 90

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const bounded = (v: unknown, min: number, max: number): v is number => finite(v) && v >= min && v <= max
export function jointIndex(joints: ControlJoint[], name: unknown): number {
  const idx = joints.findIndex((j) => j.name === name)
  if (idx < 0) throw Error('DIRECT_UNKNOWN_JOINT: ' + String(name))
  return idx
}
export function withinRange(j: ControlJoint, v: unknown): number {
  if (!finite(v) || (j.range && !bounded(v, j.range[0], j.range[1]))) {
    throw Error(
      'DIRECT_OUT_OF_RANGE: ' + j.name + ' ' + String(v) + ' ' + j.unit + ' [' + (j.range?.join(', ') ?? '') + ']',
    )
  }
  return v
}

/** 只接受一行一个允许的函数和 JSON 参数。计数循环无嵌套，展开后仍受动作总预算约束。 */
export function compileProgram(code: string, schema: ControlSchema): Primitive[] {
  if (typeof code !== 'string' || code.length > 4096) throw Error('DIRECT_PROGRAM_SIZE')
  const result: Primitive[] = []
  let repeat: { count: number; start: number } | undefined
  const { joints, profile } = schema
  const lines = code.split(/\r?\n/)
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!.trim().replace(/;$/, '')
    if (!line || line.startsWith('#')) continue
    const fail = () => Error('DIRECT_INVALID_INSTRUCTION: ' + (n + 1) + ' · ' + line.slice(0, 120))
    if (line === 'end') {
      if (!repeat || repeat.start === result.length) throw fail()
      const body = result.slice(repeat.start)
      for (let k = 1; k < repeat.count; k++) result.push(...body)
      repeat = undefined
    } else {
      const call = /^([a-zA-Z]+)\s*\((.*)\)$/.exec(line)
      if (!call) throw fail()
      let args: unknown[]
      try {
        args = JSON.parse('[' + call[2] + ']')
      } catch {
        throw fail()
      }
      const [a, b, c] = args,
        op = call[1]
      if (op === 'repeat' && !repeat && args.length === 1 && bounded(a, 1, 8) && Number.isInteger(a)) {
        repeat = { count: a, start: result.length }
      } else if ((op === 'move' || op === 'shift' || op === 'check') && typeof a === 'string' && finite(b)) {
        const joint = joints[jointIndex(joints, a)]!
        if (op === 'check' && args.length === 3 && bounded(c, 0, 1))
          result.push({ op, joint: a, value: withinRange(joint, b), tolerance: c })
        else if ((op === 'move' || op === 'shift') && args.length === 2)
          result.push({ op, joint: a, value: op === 'move' ? withinRange(joint, b) : b })
        else throw fail()
      } else if (op === 'home' && !args.length && joints.length) result.push({ op })
      else if (op === 'pose' && args.length === 1 && Array.isArray(a) && a.length === joints.length && joints.length) {
        result.push({ op, values: joints.map((j, i) => withinRange(j, a[i])) })
      } else if (op === 'tcp' && args.length === 3 && args.every((v) => bounded(v, -0.2, 0.2))) {
        result.push({ op, delta: args as [number, number, number] })
      } else if (op === 'grip' && args.length === 1 && bounded(a, 0, 0.5)) {
        if (!schema.gripper) throw Error('DIRECT_GRIPPER_UNAVAILABLE')
        result.push({ op, width: a })
      } else if (op === 'wait' && args.length === 1 && bounded(a, 0.01, 5)) result.push({ op, seconds: a })
      else if (
        op === 'policy' &&
        args.length === 4 &&
        bounded(a, 0.02, 10) &&
        args.slice(1).every((v) => bounded(v, -1, 1))
      ) {
        if (!profile.policy) throw Error('DIRECT_POLICY_NOT_BOUND')
        result.push({ op, seconds: a, command: args.slice(1) as number[] })
      } else if (op === 'vla' && args.length === 1 && bounded(a, 0.02, 10)) {
        if (!profile.vla) throw Error('DIRECT_VLA_NOT_BOUND')
        result.push({ op, seconds: a })
      } else throw fail()
    }
    if (result.length > DIRECT_MAX_STEPS) throw Error('DIRECT_STEP_LIMIT')
  }
  if (repeat || !result.length) throw Error('DIRECT_INCOMPLETE_PROGRAM')
  if (profile.live && result.some(item => item.op !== 'policy')) throw Error('DIRECT_VISUAL_POLICY_ONLY')
  return result
}

/** 所有绝对/相对目标在提交前复核；未指定关节保持本次实测位置。 */
export function resolvePose(step: Primitive, schema: ControlSchema, frame: RobotFeedback): number[] | undefined {
  if (step.op === 'home') return [...schema.home]
  if (step.op === 'pose') return [...step.values]
  if (step.op !== 'move' && step.op !== 'shift' && step.op !== 'check') return
  const i = jointIndex(schema.joints, step.joint)
  const actual = frame.positions[i]!
  if (step.op === 'check') {
    if (Math.abs(actual - step.value) > step.tolerance)
      throw Error('DIRECT_CHECK_FAILED: ' + step.joint + ' = ' + actual)
    return
  }
  const next = [...frame.positions]
  next[i] = withinRange(schema.joints[i]!, step.op === 'move' ? step.value : actual + step.value)
  return next
}

export function stopIntent(text: string) {
  return /^(?:(?:请\s*)?(?:立即|马上|现在|先)?\s*(?:改为|改成)?\s*(?:停止(?:控制|行走|移动)?|停下|停住|停一下|停|急停|别动|暂停|取消)|(?:please\s+)?(?:stop|halt|cancel|pause)(?:\s+now)?)[。！!.\s]*$/i.test(
    text.trim(),
  )
}

/** 常用指令直接落地。只认完整指令，模糊语句交给显式开启的会话模型或请用户改写。 */
export function localProgram(text: string, schema: ControlSchema): string | undefined {
  const focus = text
    .trim()
    .replace(/[。！!]$/, '')
    .trim()
  if (!focus || /^(运行程序|执行程序|执行已加载程序|run)$/i.test(focus)) return schema.profile.program
  if (/^(回到起点|回到初始位置|回原位|回到加载位置|home)$/i.test(focus)) return 'home()'
  if (/^(?:运行|执行)\s*VLA$/i.test(focus)) return 'vla(1)'
  const walk = /^(前进|后退|左转|右转|向前走|向后走)(?:\s*([0-9.]+)\s*秒)?$/.exec(focus)
  if (walk) {
    const cmd: Record<string, number[]> = {
      前进: [0.2, 0, 0],
      后退: [-0.2, 0, 0],
      向前走: [0.2, 0, 0],
      向后走: [-0.2, 0, 0],
      左转: [0, 0, 0.25],
      右转: [0, 0, -0.25],
    }
    return 'policy(' + Number(walk[2] ?? 1) + ',' + cmd[walk[1]!]!.join(',') + ')'
  }
  const translate = /^(?:末端|夹爪)向?(上|下|左|右|前|后)(?:移动|移)?\s*([0-9.]+)\s*(毫米|厘米|米|mm|cm|m)$/.exec(focus)
  if (translate) {
    const axis: Record<string, number[]> = {
      上: [0, 0, 1],
      下: [0, 0, -1],
      左: [0, 1, 0],
      右: [0, -1, 0],
      前: [1, 0, 0],
      后: [-1, 0, 0],
    }
    const d =
      Number(translate[2]) * (/^(毫米|mm)$/.test(translate[3]!) ? 0.001 : /^(厘米|cm)$/.test(translate[3]!) ? 0.01 : 1)
    return 'tcp(' + axis[translate[1]!]!.map((s) => s * d).join(',') + ')'
  }
  const grip = /^(?:夹爪|grip)\s*(?:张开|到|设为|打开)?\s*([0-9.]+)\s*(毫米|厘米|米|mm|cm|m)$/i.exec(focus)
  if (grip)
    return (
      'grip(' +
      Number(grip[1]) * (/^(毫米|mm)$/i.test(grip[2]!) ? 0.001 : /^(厘米|cm)$/i.test(grip[2]!) ? 0.01 : 1) +
      ')'
    )
  if (/^(?:闭合夹爪|夹爪闭合|合上夹爪)$/.test(focus)) return 'grip(0)'
  const wave = /^(?:左右摆动|摆动|挥手|wave)\s*([1-8]?)\s*(?:次)?$/i.exec(focus)
  if (wave) {
    const k = schema.joints.findIndex((j) => j.unit === 'rad' && j.range)
    if (k < 0) throw Error('DIRECT_SWING_UNAVAILABLE')
    const j = schema.joints[k]!,
      center = schema.home[k]!,
      r = Math.min(0.24, center - j.range![0], j.range![1] - center)
    if (r < 0.05) throw Error('DIRECT_SWING_RANGE')
    const name = JSON.stringify(j.name)
    return [
      'repeat(' + Number(wave[1] || 1) + ')',
      'move(' + name + ',' + (center + r) + ')',
      'move(' + name + ',' + (center - r) + ')',
      'end',
      'home()',
    ].join('\n')
  }
  const sequence = focus.split(/(?:，|,)?(?:然后|再把|接着)/).map((s) => s.trim())
  if (sequence.length > 1) {
    if (sequence.length > DIRECT_MAX_STEPS || sequence.some((s) => !s)) throw Error('DIRECT_INVALID_INSTRUCTION')
    const codes = sequence.map((part) => localProgram(part, schema))
    if (codes.every((code) => code !== undefined)) return codes.join('\n')
    return
  }
  const line = focus
    .replace(/^(?:将|把|让)\s*/, '')
    .replace(/^第?([1-9]\d*)\s*(?:号)?关节/, (_, i) => schema.joints[Number(i) - 1]?.name ?? '')
    .replace(
      /^第([一二三四五六七八九十])(?:个)?关节/,
      (_, i) => schema.joints['一二三四五六七八九十'.indexOf(i)]?.name ?? '',
    )
  const move =
    /^(.+?)\s*(转到|转至|移动到|移到|设为|到|=|增加|减少|转动|移动|\+=|-=|to|by)\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(度|°|deg|弧度|rad|毫米|厘米|米|mm|cm|m)?$/i.exec(
      line,
    )
  if (move) {
    const j = schema.joints.find((x) => x.name === move[1]?.trim())
    if (!j) return
    const op = move[2]!,
      unit = move[4] ?? j.unit
    const degrees = /^(度|°|deg)$/i.test(unit)
    if (j.unit === 'rad' ? !degrees && !/^(弧度|rad)$/i.test(unit) : !/^(毫米|厘米|米|mm|cm|m)$/i.test(unit))
      throw Error('DIRECT_UNIT_MISMATCH: ' + j.unit)
    const value =
      Number(move[3]) *
      (degrees ? Math.PI / 180 : /^(毫米|mm)$/i.test(unit) ? 0.001 : /^(厘米|cm)$/i.test(unit) ? 0.01 : 1)
    return (
      (/^(增加|减少|转动|移动|\+=|-=|by)$/i.test(op) ? 'shift' : 'move') +
      '(' +
      JSON.stringify(j.name) +
      ',' +
      (op === '减少' || op === '-=' ? -value : value) +
      ')'
    )
  }
  if (/^(?:move|shift|home|pose|tcp|grip|wait|check|repeat|policy|vla)\s*\(/.test(focus)) return focus
  return
}

export type DirectPhase = 'loaded' | 'running' | 'stopping' | 'stopped' | 'completed' | 'failed'
/** 供用户核对的观测、动作和结果。序号在同一个控制器内单调递增。 */
export type DirectEvent = {
  seq: number
  at: number
  round: number
  intent: number
  layer: 'S2' | 'S1' | 'S0' | 'VLA' | 'WAM' | 'human'
  kind: 'goal' | 'observe' | 'plan' | 'act' | 'feedback' | 'stop' | 'error'
  text: string
}

export interface DirectStatus extends ControlTarget, ControlSchema {
  events?: DirectEvent[]
  missionProgress?: {
    completed: number
    firstStep: number
    lastStep: number
    stalled: number
    lastMotionM?: number
    lastYawRad?: number
  }
  controlId: string
  phase: DirectPhase
  owner: 'human' | 'agent'
  focus: string
  intent: number
  /** 异步规划期间正在执行的单一动作，不代表已完成。 */
  pendingCall?: string
  intentSource?: 'local-gait' | 'model'
  step: number
  decisions: number
  current?: string
  feedback: RobotFeedback
  goal?: number[]
  lastError?: string
  stopReason?: string
  jobId?: string
  lastPolicyRun?: string
  sourceResult?: ControlRunReceipt
  route?: string
  /** 指令收讫到第一条新参考值提交给仿真器的时间，不是任务完成延迟。 */
  redirectMs?: number
  /** 当前重点下 S0 已执行完成的模型动作。不会从界面文案或用户输入推断执行状态。 */
  completedCalls?: string[]
  lastProgram?: string
  history: string[]
}
