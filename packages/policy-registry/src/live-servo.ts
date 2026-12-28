import type { Frame } from '../../lyapunov-contracts/src/types.ts'
import { ObjectGate, type ObjectReading } from './object-gate.ts'
import { validObjectQuery, type ControlSequence } from '../../sim-contract/src/control-sources.ts'
import type { SimWorlds } from '../../sim-contract/src/index.ts'
import { servoStep } from '../../robot-workflows/src/live-skills.ts'
import { LivePlan } from '../../robot-workflows/src/live-plan.ts'

type Live = NonNullable<ControlSequence['live']>
type Command = ControlSequence['segments'][number]
type Sample = { stepIndex: number; x: number | null; area: number; sampleStartMs: number; sampleEndMs: number }

export function liveOptions(value: Live): Live {
  if (!value || typeof value !== 'object' || Object.keys(value).some(k=>!['camera','color','targetArea','interval','query'].includes(k)) ||
      ('query' in value && !validObjectQuery(value.query)) ||
      typeof value.camera !== 'string' || !value.camera.trim() || value.camera.trim() !== value.camera ||
      value.camera.length > 256 || /[\u0000-\u001f]/.test(value.camera) ||
      !['red','green','blue'].includes(value.color) || !Number.isInteger(value.interval) ||
      value.interval < 2 || value.interval > 25 || !Number.isFinite(value.targetArea) ||
      value.targetArea < 0.001 || value.targetArea > 0.8) throw Error('POLICY_VISUAL_CONFIG_INVALID')
  return {camera: value.camera, color: value.color, interval: value.interval, targetArea: value.targetArea,
    ...(value.query !== undefined ? {query:value.query} : {})}
}

/** 文字识别在独立线程中执行。只保留同一条链的一次在途请求与上一次已核实观测。 */
type Reading = ObjectReading
type InFlight = {
  started: number
  ready: Promise<void>
  result?: { sample: Reading } | { error: unknown }
  signal: AbortSignal
}
const firstObjectMs = 750

async function waitForObject(request: InFlight, signal: AbortSignal) {
  signal.throwIfAborted()
  let abort!: () => void
  let timeout!: ReturnType<typeof setTimeout>
  try {
    await Promise.race([request.ready, new Promise<void>((resolve,reject)=>{
      abort=()=>reject(signal.reason)
      signal.addEventListener('abort',abort,{once:true})
      timeout=setTimeout(resolve, Math.max(0,firstObjectMs-(performance.now()-request.started)))
    })])
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort',abort)
  }
  signal.throwIfAborted()
}

function bodyYaw(frame: Frame, entityId: string) {
  const body = frame.entities.find(e => e.entityId === entityId)
  if (!body) return undefined
  const [x,y,z,w] = body.transform.quaternion
  if (![x,y,z,w].every(Number.isFinite) || Math.abs(Math.hypot(x,y,z,w) - 1) > .001)
    throw Error('POLICY_VISUAL_FRAME_MISMATCH')
  return Math.atan2(2 * (w*z+x*y), 1 - 2 * (y*y+z*z))
}

function objectObserver(sim: SimWorlds, entityId: string, camera: string, query: string, interval: number) {
  const observe = sim.trackObject?.bind(sim)
  if (!observe) throw Error('POLICY_VISUAL_OBJECT_UNAVAILABLE')
  const gate = new ObjectGate()
  let pending: InFlight | undefined
  let last: Reading | undefined
  let binding: Pick<Frame, 'worldId' | 'generation' | 'sceneRevision'> | undefined
  let previousStep = -1
  let previousTime = -1
  let nextCycle = 0
  let owner: AbortSignal | undefined

  // 同一条链不排队。收到上一次回执的这一拍即可发新图，不白等一个控制周期。
  function consume() {
    if (!pending?.result) return false
    const answer = pending.result
    pending = undefined
    if ('error' in answer) {
      last = undefined
      const code = (answer.error as {code?:unknown} | null)?.code
      if (code !== 'S1_OBJECT_TIMEOUT' && code !== 'S1_OBJECT_BUSY') throw answer.error
      return false
    }
    last = answer.sample
    return true
  }

  return async (frame: Frame, cycle: number, signal: AbortSignal) => {
    signal.throwIfAborted()
    owner?.throwIfAborted()
    owner = signal
    const {worldId, generation, sceneRevision, stepIndex, simTime} = frame
    binding ??= {worldId, generation, sceneRevision}
    if (binding.worldId !== worldId || binding.generation !== generation || binding.sceneRevision !== sceneRevision ||
        !Number.isSafeInteger(sceneRevision) || sceneRevision! < 0 ||
        !Number.isSafeInteger(stepIndex) || stepIndex <= previousStep ||
        !Number.isFinite(simTime) || simTime < 0 || simTime < previousTime)
      throw Error('POLICY_VISUAL_FRAME_MISMATCH')
    previousStep = stepIndex
    previousTime = simTime
    pending?.signal.throwIfAborted()
    let sampled = consume()
    if (!pending && cycle >= nextCycle) {
      const yaw = camera === '@body' ? bodyYaw(frame, entityId) : undefined
      const started = performance.now()
      const request: InFlight = {started, signal, ready:Promise.resolve()}
      request.ready = observe(worldId, {entityId, expectedGeneration:generation, camera, query}).then(raw => {
        if (signal.aborted) return
        if (!raw || raw.worldId !== worldId || raw.generation !== generation ||
            raw.sceneRevision !== sceneRevision || raw.stepIndex !== stepIndex)
          throw Error('POLICY_VISUAL_FRAME_MISMATCH')
        const {x, area} = raw
        if (!Number.isFinite(area) || area < 0 || area > 1 ||
            (x === null ? area !== 0 : !Number.isFinite(x) || Math.abs(x) > 1 || area === 0))
          throw Error('POLICY_VISUAL_OBSERVATION_INVALID')
        request.result = {sample:{stepIndex, simTime, x, area, bodyYaw:yaw, sampleStartMs:started, sampleEndMs:performance.now()}}
      }).catch(error => { request.result = {error} })
      pending = request
      nextCycle = cycle + interval
      if (cycle === 0) {
        await waitForObject(request, signal)
        sampled = consume()
      }
    }
    signal.throwIfAborted()
    const decision = gate.step(last, sampled, performance.now(), simTime)
    const fresh = decision.gate !== 'expired'
    const sample = (fresh ? last : undefined) ?? {stepIndex:null, sampleStartMs:null, sampleEndMs:null}
    return {sampled:sampled && fresh, sample:{...sample,...decision}, pending:Boolean(pending)}
  }
}

/** 每个连续执行区间独立持有最新一次真实 RGB 观测，不在机器人、命令或运行间共享。 */
export function liveServo(sim: SimWorlds, entityId: string, options: Live) {
  const { camera, color, interval, targetArea, query } = liveOptions(options)
  const object = query === undefined ? undefined : objectObserver(sim, entityId, camera, query, interval)
  const observe = object ? undefined : sim.trackColor?.bind(sim)
  if (!object && !observe) throw Error('POLICY_VISUAL_UNAVAILABLE')
  const plan = new LivePlan()
  let last: Sample | undefined
  let visualSamples = 0, visualHolds = 0, visualArrivals = 0
  return {
    metrics: () => ({ visualSamples, visualHolds, visualArrivals }),
    async next(frame: Frame, cycle: number, segment: number, requested: Command, signal: AbortSignal) {
      signal.throwIfAborted()
      const recognition = object ? await object(frame,cycle,signal) : undefined
      signal.throwIfAborted()
      const sampled = recognition ? recognition.sampled : !last || cycle % interval === 0
      if (sampled && !recognition) {
        const sampleStartMs = performance.now()
        // 只读取景可能尚在软件渲染。人工撤销时不再等待该帧，也不让迟到的结果更新技能。
        let abort!: () => void
        const cancelled = new Promise<never>((_,reject)=>{
          abort=()=>reject(signal.reason)
          signal.addEventListener('abort',abort,{once:true})
        })
        let sample
        try {
          sample=await Promise.race([
            observe!(frame.worldId,{entityId,expectedGeneration:frame.generation,camera,color}),cancelled,
          ])
        } finally {
          signal.removeEventListener('abort',abort)
        }
        const sampleEndMs = performance.now()
        signal.throwIfAborted()
        if (!sample || sample.worldId !== frame.worldId || sample.generation !== frame.generation ||
            sample.sceneRevision !== frame.sceneRevision || sample.stepIndex !== frame.stepIndex ||
            !Number.isSafeInteger(sample.stepIndex) || sample.stepIndex < 0 ||
            (last && sample.stepIndex <= last.stepIndex)) throw Error('POLICY_VISUAL_FRAME_MISMATCH')
        const { x, area, stepIndex } = sample
        if (!Number.isFinite(area) || area < 0 || area > 1 ||
            (x === null ? area !== 0 : !Number.isFinite(x) || x < -1 || x > 1 || area === 0))
          throw Error('POLICY_VISUAL_OBSERVATION_INVALID')
        last = { stepIndex, x, area, sampleStartMs, sampleEndMs }
      }
      if (sampled) visualSamples++
      const current = recognition ? recognition.sample : last!
      const { x, area } = current
      const { mode, command } = servoStep({ x, area, targetArea, command: requested })
      const objectLock = recognition?.sample.gate
      const event = plan.next({ cycle, segment, requested, command, mode, sampled, visible:x!==null,
        ...(objectLock === 'locked' || objectLock === 'confirm' ? {objectLock} : {}) })
      if (event.skill === 'lost' || event.skill === 'confirm') visualHolds++
      if (event.skill === 'arrived') visualArrivals++
      // 失联、到达或原地保持时继续推理站稳姿态，不能继承上一拍行走速度。
      const paused = x === null || mode === 'hold' || mode === 'arrived' ||
        !(requested.vx || requested.vy || requested.yaw)
      if ((mode === 'align' || requested.vx === 0) && event.command.vx !== 0)
        throw Error('POLICY_VISUAL_UNEXPECTED_FORWARD')
      return { command: paused ? {seconds:requested.seconds,vx:0,vy:0,yaw:0} : event.command,
        visual: { ...current, mode, sampled, camera, color, targetArea, skill:event.skill, revision:event.revision,
          ...(recognition ? {query, pending:recognition.pending} : {}) } }
    },
  }
}
