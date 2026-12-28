import type { Transform } from '../../lyapunov-contracts/src/types.ts'
import type { ControlProfile, DirectEvent, DirectStatus, Primitive, RobotFeedback } from './direct-program.ts'

/** 仅当前会话内的人类可以明确授权长任务。直接创建控制器也使用同一边界。 */
export function validateMission(profile: ControlProfile, owner: DirectStatus['owner']) {
  const m = profile.mission
  if (m === undefined) return
  if (!profile.policy || profile.vla) throw Error('DIRECT_MISSION_INVALID')
  if (owner !== 'human' || profile.planner !== 'session') throw Error('DIRECT_MISSION_HUMAN_REQUIRED')
  if (!m || typeof m !== 'object' || Array.isArray(m) ||
      Object.keys(m).some(k => k !== 'maxRounds' && k !== 'maxSeconds') ||
      !Number.isSafeInteger(m.maxRounds) || m.maxRounds < 1 || m.maxRounds > 256 ||
      !Number.isSafeInteger(m.maxSeconds) || m.maxSeconds < 1 || m.maxSeconds > 1800)
    throw Error('DIRECT_MISSION_INVALID')
}


/** 延长任务预算时，单个行走窗口仍执行相同的限幅。 */
export function validateWindow(step: Primitive) {
  if (step.op !== 'policy' || step.command.length !== 3 ||
      step.seconds < 0.2 || step.seconds > 2.5 || Math.abs(step.seconds * 50 - Math.round(step.seconds * 50)) > 1e-6 ||
      step.command.some((v, i) => !Number.isFinite(v) || Math.abs(v) > [0.22, 0.18, 0.30][i]!))
    throw Error('DIRECT_MISSION_ACTION_LIMIT')
}

export function permitsRepeat(state: DirectStatus) {
  if (!state.profile.mission || !state.missionProgress || /仅一次|只.{0,6}一次|不要重复|不重复|\bonce\b/i.test(state.focus)) return false
  return /巡逻|巡视|巡查|持续|往返|循环|继续|重复|反复|长时间|保持|一直|每轮|多轮|多次|不断|每次|直到|跟随|跟踪|追踪|搜寻|探索|\b(?:patrol|continu(?:e|ous|ously)|repeat|loop|each|until|keep|explore|follow|track)\b/i.test(state.focus)
}

export function basePose(transform?: Transform): RobotFeedback['basePose'] {
  if (!transform) return
  const { position: p, quaternion: q } = transform
  if (!Array.isArray(p) || p.length !== 3 || !Array.isArray(q) || q.length !== 4 ||
      ![...p, ...q].every(Number.isFinite) || Math.abs(Math.hypot(...q) - 1) > 1e-3) return
  const [x, y, z, w] = q
  return { x: p[0], y: p[1], yaw: Math.atan2(2 * (w*z + x*y), 1 - 2 * (y*y + z*z)) }
}

/** 针对当前重点，只记录实际完成的动作和实测运动量。原始回复、历史画面不进入滚动摘要。 */
export function trackProgress(state: DirectStatus, step: Primitive, before: RobotFeedback, model: boolean) {
  const after = state.feedback
  const previous = state.missionProgress
  if (!Number.isSafeInteger(after.stepIndex) || after.stepIndex < before.stepIndex ||
      after.simTime < before.simTime || !Number.isFinite(after.simTime)) throw Error('DIRECT_STALE_FRAME')
  const advanced = after.stepIndex > before.stepIndex
  let stalled = !advanced
  let lastMotionM: number | undefined
  let lastYawRad: number | undefined
  const a = before.basePose, b = after.basePose
  if (a && b) {
    const dx = b.x - a.x, dy = b.y - a.y
    lastMotionM = Math.hypot(dx, dy)
    lastYawRad = Math.atan2(Math.sin(b.yaw - a.yaw), Math.cos(b.yaw - a.yaw))
    if (step.op === 'policy') {
      const [vx, vy, yaw] = step.command as [number, number, number]
      const speed = Math.hypot(vx, vy)
      const forward = dx * Math.cos(a.yaw) + dy * Math.sin(a.yaw)
      const left = -dx * Math.sin(a.yaw) + dy * Math.cos(a.yaw)
      // 投影到命令方向，不能把惯性反冲、身体横摆或原地踏步算作成功前进。
      const projected = speed ? (forward * vx + left * vy) / speed : 0
      const moving = speed && projected >= Math.min(0.02, Math.max(0.002, speed * step.seconds * 0.1))
      const turning = yaw && Math.sign(yaw) * lastYawRad >= Math.min(0.04, Math.max(0.004, Math.abs(yaw) * step.seconds * 0.1))
      const aligning = state.profile.live && speed > 0 && Math.abs(lastYawRad) >= 0.04 && !state.sourceResult?.visualHolds
      if (speed || yaw) stalled = !advanced || !(moving || turning || aligning)
    }
  } else if (step.op === 'policy' && step.command.some(v => v !== 0)) {
    throw Error('DIRECT_MISSION_POSE_UNAVAILABLE')
  }
  if (step.op === 'policy' || step.op === 'vla') {
    const controls = state.sourceResult?.controls
    if (!Number.isSafeInteger(controls) || !controls || controls < 1) throw Error('DIRECT_MISSION_EMPTY_RECEIPT')
  }
  if (step.op === 'check' || step.op === 'wait' || step.op === 'policy' && step.command.every(v => v === 0))
    stalled = true
  state.missionProgress = {
    completed: (previous?.completed ?? 0) + (model ? 1 : 0),
    firstStep: previous?.firstStep ?? before.stepIndex,
    lastStep: after.stepIndex,
    stalled: stalled ? (previous?.stalled ?? 0) + 1 : 0,
    lastMotionM, lastYawRad,
  }
  return state.missionProgress
}

/** 可见执行流只从已编译动作、观测和回执生成，不存原始模型文本或异常细节。 */
export function recordEvent(state: DirectStatus, layer: DirectEvent['layer'], kind: DirectEvent['kind'], text: string, round = state.decisions) {
  const events = state.events ??= []
  events.push({ seq: (events.at(-1)?.seq ?? 0) + 1, at: Date.now(), intent: state.intent, round, layer, kind, text: text.slice(0, 160) })
  if (events.length > 160) events.splice(0, events.length - 160)
}

export function movementLabel(step: Primitive) {
  if (step.op === 'policy') {
    const [vx, vy, yaw] = step.command
    const movement = [vx && (vx > 0 ? '前进' : '后退'), vy && (vy > 0 ? '左移' : '右移'),
      yaw && (yaw > 0 ? '左转' : '右转')].filter(Boolean).join('、')
    return (movement || '站稳') + ' ' + step.seconds + ' 秒'
  }
  if (step.op === 'vla') return '视觉动作策略 ' + step.seconds + ' 秒'
  if (step.op === 'wait') return '等待 ' + step.seconds + ' 秒'
  return { move: '关节目标', shift: '关节相对运动', home: '回到起始位置', pose: '目标姿态', grip: '夹爪动作',
    tcp: '末端运动', check: '核对关节位置' }[step.op]
}

export function recordReceipt(state: DirectStatus, step: Primitive, round: number) {
  const source = step.op === 'policy' || step.op === 'vla' ? state.sourceResult : undefined
  if (state.profile.live && source?.visualSamples !== undefined) recordEvent(state, 'S1', 'feedback',
    '采样 ' + source.visualSamples + ' 次，保持 ' + (source.visualHolds ?? 0) + ' 拍，到达 ' + (source.visualArrivals ?? 0) + ' 拍', round)
  if (state.profile.wam && source?.predictions) recordEvent(state, 'WAM', 'feedback', '预测 ' + source.predictions + ' 次', round)
  const progress = state.missionProgress
  const pose = progress?.lastMotionM === undefined ? '' : '，平移 ' + progress.lastMotionM.toFixed(3) + ' 米，转角 ' + progress.lastYawRad?.toFixed(3) + ' 弧度'
  const where = progress ? '，物理步 ' + progress.lastStep + pose : ''
  recordEvent(state, step.op === 'vla' ? 'VLA' : 'S0', 'feedback', source
    ? '执行器回读 ' + source.controls + ' 个控制周期' + where : movementLabel(step) + ' 已返回' + where, round)
}
