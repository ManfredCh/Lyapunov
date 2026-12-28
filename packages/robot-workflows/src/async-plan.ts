import type { SimWorlds } from '../../sim-contract/src/index.ts'
import { requestedDirections, requestedQuantities } from './direct-draft.ts'
import { compileProgram, DIRECT_MAX_DECISIONS, type DirectStatus, type Primitive } from './direct-program.ts'

/** 只允许预取明确顺序中的下一段行走。先观察执行结果才能决定的条件分支留给普通决策。 */
export function nextMotion(state: DirectStatus, current: Primitive) {
  if (state.profile.planner !== 'session' || !state.profile.policy || state.profile.vla ||
      current.op !== 'policy' || state.decisions >= (state.profile.mission?.maxRounds ?? DIRECT_MAX_DECISIONS) ||
      (state.missionProgress?.completed ?? 0) > (state.completedCalls?.length ?? 0) ||
      /如果|若|当|直到|等到|遇到|看见|看到|一旦|取决于|判断|条件|否则|是否|\b(if|when|until|unless|once|whether|depending|after seeing)\b/i.test(state.focus)) return
  const directions = requestedDirections(state.focus)
  const completed = state.completedCalls ?? []
  if (directions.length < 2 || (state.lastProgram?.length ?? 0) > 240 ||
      completed.some(code => code.length >= 240 || !/^\s*policy\s*\(/.test(code))) return
  const moves = completed.flatMap(code => compileProgram(code, state))
    .concat(current).filter(step => step.op === 'policy' && step.command.some(v => v !== 0))
  if (moves.length >= directions.length || moves.some((m, i) => direction(m) !== directions[i])) return
  // 状态投影中 pendingCall 与完成记录分开；这里只从已校验、未截断的运动段推算索引。
  return { direction: directions[moves.length]!, count: directions.length, index: moves.length }
}

function direction(step: Primitive) {
  if (step.op !== 'policy' || step.command.filter(v => v !== 0).length !== 1) return
  const [vx, vy, yaw] = step.command
  if (vx) return vx > 0 ? 'FORWARD' : 'BACK'
  if (vy) return vy > 0 ? 'LEFT_STEP' : 'RIGHT_STEP'
  if (yaw) return yaw > 0 ? 'LEFT_TURN' : 'RIGHT_TURN'
}

/** 预取结果没有执行权限。执行器仍须完成前段、复读世界与来源，再进行常规编译及去重。 */
export function previewMotion(
  signal: AbortSignal,
  intent: number,
  expected: NonNullable<ReturnType<typeof nextMotion>>,
  request: (signal: AbortSignal) => Promise<string>,
) {
  const lifetime = new AbortController()
  const combined = AbortSignal.any([signal, lifetime.signal])
  // 明确收纳提前失败的推理。就算策略先失败、预取被丢弃，也不会留下未处理的拒绝。
  const result = request(combined).then(
    code => ({ ok: true, code } as const),
    error => ({ ok: false, error } as const),
  )
  return {
    discard: () => lifetime.abort(),
    async consume(state: DirectStatus) {
      const response = await result
      combined.throwIfAborted()
      if (state.intent !== intent || state.phase !== 'running') throw Error('DIRECT_ASYNC_STALE')
      if (!response.ok) throw response.error
      if (response.code.trim() === 'done()') throw Error('DIRECT_ASYNC_INCOMPLETE')
      if (/[\r\n]/.test(response.code.trim())) throw Error('DIRECT_MODEL_EXTRA_OUTPUT')
      let steps: Primitive[]
      try {
        steps = compileProgram(response.code, state)
      } catch {
        throw Error('DIRECT_MODEL_INVALID_OUTPUT')
      }
      const step = steps[0]
      if (steps.length !== 1 || step?.op !== 'policy' || direction(step) !== expected.direction)
        throw Error('DIRECT_ASYNC_DIRECTION')
      const { rates, durations } = requestedQuantities(state.focus)
      const rate = rates.length === expected.count ? rates[expected.index] : undefined
      if (durations.length === expected.count && durations[expected.index] !== step.seconds ||
          rate && (rate.turn !== Boolean(step.command[2]) || !step.command.some(v => Math.abs(v) === rate.value)))
        throw Error('DIRECT_GAIT_MISMATCH')
      return response.code
    },
  }
}

/** 订阅可能立刻重放上次画面。只取本代次、首次推进之后的实测帧。
 * 低频发布的 Provider 最晚在本段结束时重新观测，不额外轮询世界。
 */
export async function afterMotionBegins(
  sim: SimWorlds, state: DirectStatus, signal: AbortSignal, motion: Promise<void>,
) {
  if (!sim.subscribeFrames) return
  let off: (() => void) | undefined
  let cancelled!: () => void
  try {
    const advanced = new Promise<void>((resolve, reject) => {
      cancelled = () => reject(signal.reason)
      signal.addEventListener('abort', cancelled, { once: true })
      signal.throwIfAborted()
      off = sim.subscribeFrames(state.worldId, frame => {
        if (frame.worldId !== state.worldId || frame.generation !== state.expectedGeneration ||
            frame.sceneRevision !== state.expectedRevision) reject(Error('DIRECT_STALE_FRAME'))
        else if (frame.stepIndex > state.feedback.stepIndex) resolve()
      })
    })
    await Promise.race([advanced, motion])
  } finally {
    signal.removeEventListener('abort', cancelled)
    off?.()
  }
}

/** 否定运动与改换绑定目标不能交给模型自由推断。直接启动、改令、草稿共用。 */
export function assertGaitGoal(focus: string, liveQuery?: string) {
  const text = focus.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ')
  if (liveQuery && (
    /(?:更换|切换|换|改)(?:成|为|到)?\s*(?:目标|跟踪|跟随|追踪|追随)|(?:目标|跟踪|跟随|追踪|追随)\s*(?:换|改|切换)|(?:改[为成]|换[为成]).{0,24}(?:追踪|追随|跟踪|跟随)/.test(text) ||
    /\b(?:switch|change|replace)\b.*\b(?:target|follow|track)\b|\b(?:follow|track)\b.*\binstead\b/.test(text)
  )) throw Error('DIRECT_TARGET_RESELECT: 请先停止，在 S1 重新选择目标后再启动。')
  if (/(?:不(?:要|许|能|再)?|禁止|别|无需|停止|取消|暂停|避免)[^，。；,.;]{0,12}(?:走|行进|前进|前行|后退|转|移|退|跨|跟随|追踪|跟踪)/.test(text) ||
      /\b(?:do not|don't|never|avoid|stop)\s+(?:\w+\s+){0,3}(?:walk|go|move|turn|rotate|follow|track|strafe|step)\w*\b/.test(text))
    throw Error('DIRECT_NEGATED_GAIT: 已拒绝将否定指令解释为运动。')
}
