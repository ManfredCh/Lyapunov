/**
 * Skydive-style full-duplex three-clock real-time streaming control for Lyapunov robots.
 *
 * Architecture (clean-room Apache-2.0):
 *  - Slow clock  : Streaming intent queue & mid-flight redirect (`start` / `push` / `redirect` / `stop`).
 *                  Begins execution on the first chunk without waiting for a full multi-step plan.
 *  - Mid clock   : Optional zero-oracle calibrated visual servoing & empty-grasp/slip check.
 *                  Consumes only robot proprioception and calibrated RGB-D observations (never sim-oracle poses).
 *  - Fast clock  : Bounded-jerk C² online trajectory generator (OTG) enforcing real `robot_describe`
 *                  joint limits, velocity/acceleration/jerk bounds, and `expectedGeneration` guards,
 *                  dispatched through the existing session-scoped `SimWorlds` owner.
 */
import { randomUUID } from 'node:crypto'
import type { Frame } from '../../lyapunov-contracts/src/types.ts'
import type { RobotDescription, SimWorlds } from '../../sim-contract/src/index.ts'

export interface OtgAxisState {
  position: number
  velocity: number
  acceleration: number
}

export interface OtgLimits {
  maxVelocity: number
  maxAcceleration: number
  maxJerk: number
  range?: readonly [number, number]
}

export interface OtgStepResult {
  state: OtgAxisState
  positionError: number
  settled: boolean
}

export interface RealtimeStreamLimits {
  /** Maximum joint velocity in rad/s (or m/s for slide joints). Default 1.5. */
  maxVelocity?: number
  /** Maximum joint acceleration in rad/s² (or m/s²). Default 6.0. */
  maxAcceleration?: number
  /** Maximum joint jerk in rad/s³ (or m/s³). Default 40.0. */
  maxJerk?: number
  /** Fast-clock control period in seconds (0.005..0.1). Default 0.02 (50 Hz). */
  tickDtS?: number
  /** Position convergence tolerance (rad or m). Default 0.015. */
  positionTolerance?: number
  /** Velocity convergence tolerance (rad/s or m/s). Default 0.05. */
  velocityTolerance?: number
  /** Safety horizon cap in seconds (0.5..120). Default 30. */
  maxDurationS?: number
  /** Maximum fast-clock control ticks (1..10000). Default 1500. */
  maxTicks?: number
  /** Hold at final target awaiting mid-flight redirects/pushes instead of completing immediately. Default true. */
  keepAliveWhileIdle?: boolean
  /** Idle timeout in ms before an idle stream auto-completes (100..60000). Default 15000. */
  idleTimeoutMs?: number
}

export interface JointStreamChunk {
  kind: 'joint'
  positions: number[]
  label?: string
  /** Optional explicit hold dwell after reaching target (seconds, 0..5). */
  holdS?: number
}

export interface GripperStreamChunk {
  kind: 'gripper'
  widthM: number
  durationS?: number
  /** If set and measured gripper width closes below this threshold, flag empty-grasp recovery. */
  emptyGraspThresholdM?: number
  label?: string
}

export type RealtimeStreamChunk = JointStreamChunk | GripperStreamChunk

export interface VisualServoConfig {
  /** Period between mid-clock visual servo polls in ticks (1..100). Default 5. */
  everyTicks?: number
  /** Ignore target joint delta smaller than this deadband (rad or m). Default 0.005. */
  deadband?: number
  /** Clamp each mid-clock visual correction per axis (rad or m). Default 0.08. */
  maxStepCorrection?: number
}

export interface VisualServoObservation {
  worldId: string
  generation: number
  stepIndex: number
  /** Zero-oracle delta in controlled joint space derived from calibrated RGB-D/vision feedback. */
  jointDelta: number[]
  /** Optional provenance note (cameraName / captureId). */
  source?: string
}

export type VisualServoCallback = (context: {
  worldId: string
  generation: number
  robotId: string
  jointNames: readonly string[]
  currentPositions: readonly number[]
  targetPositions: readonly number[]
  stepIndex: number
  signal: AbortSignal
}) => Promise<VisualServoObservation | null>

export interface RealtimeStreamStartInput {
  worldId: string
  robotId: string
  expectedGeneration: number
  /** Explicit controlled joint subset; defaults to all non-gripper controlled joints from robot_describe. */
  jointNames?: string[]
  /** Initial target chunk — stream begins executing immediately on this first chunk. */
  target: RealtimeStreamChunk
  /** Optional additional queued chunks (half-duplex / full-duplex pipeline). */
  queue?: RealtimeStreamChunk[]
  limits?: RealtimeStreamLimits
  visualServo?: VisualServoConfig
  /** Optional explicit streamId for correlation. */
  streamId?: string
  /** Explicit opt-in when jointNames is a strict subset of controlledJointNames (preserves gripper ctrl). */
  partialJointVector?: boolean
}

export interface RealtimeStreamRedirectInput {
  streamId: string
  expectedGeneration?: number
  /** New immediate target that smoothly preempts the in-flight motion from current velocity/acceleration. */
  target: RealtimeStreamChunk
  /** Replace any queued subsequent chunks (default true). Set false to keep queued tail after redirect. */
  replaceQueue?: boolean
  /** Optional new tail chunks after the redirected target. */
  queue?: RealtimeStreamChunk[]
}

export interface RealtimeStreamPushInput {
  streamId: string
  expectedGeneration?: number
  chunks: RealtimeStreamChunk[]
}

export type RealtimeStreamState =
  | 'running'
  | 'holding'
  | 'completed'
  | 'stopped'
  | 'recovery-required'
  | 'faulted'

export interface RealtimeStreamStatus {
  streamId: string
  sessionId: string
  worldId: string
  generation: number
  robotId: string
  jointNames: string[]
  state: RealtimeStreamState
  activePhaseLabel: string | null
  activePhaseKind: RealtimeStreamChunk['kind'] | null
  completedPhases: number
  queueLength: number
  tickCount: number
  stepIndex: number | null
  frameId: string
  simTime: number | null
  elapsedMs: number
  redirectCount: number
  lastRedirectLatencyMs: number | null
  visualCorrectionCount: number
  lastVisualSource: string | null
  currentPositions: number[]
  currentVelocities: number[] | null
  plannedPositions: number[]
  targetPositions: number[]
  maxJointError: number
  /** Control convergence only — never equates to physical task success (check sim_task_check / observations). */
  targetReached: boolean
  graspAnomaly: { kind: 'empty-grasp'; measuredWidthM: number; thresholdM: number; stepIndex: number | null } | null
  stopReason: string | null
  lastError: string | null
  /** Explicitly attests this stream uses only proprioception + calibrated vision, never sim-oracle target poses. */
  zeroOracle: true
}

const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value))
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/**
 * Single-axis bounded-jerk C² online trajectory generator step.
 * Uses third-order position feedback with bounded jerk so mid-flight
 * target redirects remain smooth without teleporting or violating joint limits.
 */
export function stepBoundedJerkOtg(
  current: OtgAxisState,
  rawTarget: number,
  dtS: number,
  limits: OtgLimits,
  positionTolerance = 0.015,
  velocityTolerance = 0.05,
): OtgStepResult {
  if (!(dtS > 0 && Number.isFinite(dtS))) throw new Error('OTG_INVALID_DT')
  if (!(limits.maxVelocity > 0 && limits.maxAcceleration > 0 && limits.maxJerk > 0)) {
    throw new Error('OTG_INVALID_LIMITS')
  }
  const target = limits.range ? clamp(rawTarget, limits.range[0], limits.range[1]) : rawTarget
  const error = target - current.position

  // 三重实极点的反馈律 e''' + 3ω e'' + 3ω² e' + ω³ e = 0。
  // 远离目标时先约束速度和加速度参考，再限制每步的加加速度。
  // 避免用一步追到制动速度的做法在小目标附近反复超调。
  const omega = Math.min(10, 0.24 / dtS, 1.6 * limits.maxJerk / limits.maxAcceleration)
  const speed = Math.min(limits.maxVelocity, 2 * limits.maxAcceleration / omega)
  const desiredVelocity = clamp(omega * error / 3, -speed, speed)
  const desiredAcceleration = clamp(omega * (desiredVelocity - current.velocity), -limits.maxAcceleration, limits.maxAcceleration)
  const jerk = clamp(3 * omega * (desiredAcceleration - current.acceleration), -limits.maxJerk, limits.maxJerk)
  let nextAcc = clamp(current.acceleration + jerk * dtS, -limits.maxAcceleration, limits.maxAcceleration)
  let nextVel = clamp(current.velocity + (current.acceleration + nextAcc) * dtS / 2, -limits.maxVelocity, limits.maxVelocity)
  let nextPos = current.position + current.velocity * dtS + (2 * current.acceleration + nextAcc) * dtS * dtS / 6

  // Hard joint range safety guard (also zeroes outward velocity/acceleration on contact with limit)
  if (limits.range) {
    if (nextPos < limits.range[0]) {
      nextPos = limits.range[0]
      if (nextVel < 0) nextVel = 0
      if (nextAcc < 0) nextAcc = 0
    } else if (nextPos > limits.range[1]) {
      nextPos = limits.range[1]
      if (nextVel > 0) nextVel = 0
      if (nextAcc > 0) nextAcc = 0
    }
  }

  const nextError = target - nextPos
  const settled = Math.abs(nextError) <= positionTolerance && Math.abs(nextVel) <= velocityTolerance
  return {
    state: { position: nextPos, velocity: nextVel, acceleration: nextAcc },
    positionError: nextError,
    settled,
  }
}

/** Clamp and deadband a zero-oracle visual servo delta vector. */
export function applyVisualServoDelta(
  targetPositions: readonly number[],
  jointDelta: readonly number[],
  ranges: ReadonlyArray<readonly [number, number] | undefined>,
  config: VisualServoConfig = {},
): { nextTargets: number[]; applied: boolean; maxAppliedDelta: number } {
  if (jointDelta.length !== targetPositions.length) {
    throw new Error('VISUAL_SERVO_DIMENSION_MISMATCH')
  }
  const deadband = config.deadband ?? 0.005
  const maxStep = config.maxStepCorrection ?? 0.08
  let applied = false
  let maxAppliedDelta = 0
  const nextTargets = targetPositions.map((value, index) => {
    const raw = jointDelta[index] ?? 0
    if (!Number.isFinite(raw) || Math.abs(raw) < deadband) return value
    const clamped = clamp(raw, -maxStep, maxStep)
    const range = ranges[index]
    const next = range ? clamp(value + clamped, range[0], range[1]) : value + clamped
    const actualDelta = Math.abs(next - value)
    if (actualDelta >= 1e-9) {
      applied = true
      maxAppliedDelta = Math.max(maxAppliedDelta, actualDelta)
    }
    return next
  })
  return { nextTargets, applied, maxAppliedDelta }
}

export function gripperJointNamesOf(description: RobotDescription): string[] {
  const declared = (description.capabilities ?? [])
    .filter(c => c.kind === 'gripper' && c.available)
    .flatMap(c => c.jointNames ?? [])
  if (declared.length) return [...new Set(declared)]
  const mapping = (description.controller as { gripper?: { jointNames?: unknown } } | undefined)?.gripper?.jointNames
  return Array.isArray(mapping) ? mapping.filter((n): n is string => typeof n === 'string') : []
}

function validateChunk(chunk: RealtimeStreamChunk, jointCount: number): void {
  if (!chunk || typeof chunk !== 'object') throw new Error('REALTIME_STREAM_CHUNK_INVALID')
  if (chunk.kind === 'joint') {
    if (!Array.isArray(chunk.positions) || chunk.positions.length !== jointCount || !chunk.positions.every(isFiniteNumber)) {
      throw new Error(`REALTIME_STREAM_JOINT_DIMENSION: expected ${jointCount} finite joint targets`)
    }
    if (chunk.holdS !== undefined && (!isFiniteNumber(chunk.holdS) || chunk.holdS < 0 || chunk.holdS > 5)) {
      throw new Error('REALTIME_STREAM_HOLD_INVALID: holdS must be in [0, 5]')
    }
    return
  }
  if (chunk.kind === 'gripper') {
    if (!isFiniteNumber(chunk.widthM) || chunk.widthM < 0 || chunk.widthM > 0.5) {
      throw new Error('REALTIME_STREAM_GRIPPER_INVALID: widthM must be in [0, 0.5]')
    }
    if (chunk.durationS !== undefined && (!isFiniteNumber(chunk.durationS) || chunk.durationS <= 0 || chunk.durationS > 5)) {
      throw new Error('REALTIME_STREAM_GRIPPER_DURATION_INVALID: durationS must be in (0, 5]')
    }
    if (chunk.emptyGraspThresholdM !== undefined && (!isFiniteNumber(chunk.emptyGraspThresholdM) || chunk.emptyGraspThresholdM < 0)) {
      throw new Error('REALTIME_STREAM_EMPTY_GRASP_THRESHOLD_INVALID')
    }
    return
  }
  throw new Error('REALTIME_STREAM_CHUNK_KIND_UNSUPPORTED')
}

function resolveLimits(raw: RealtimeStreamLimits | undefined) {
  const maxVelocity = raw?.maxVelocity ?? 1.5
  const maxAcceleration = raw?.maxAcceleration ?? 6.0
  const maxJerk = raw?.maxJerk ?? 40.0
  const tickDtS = raw?.tickDtS ?? 0.02
  const positionTolerance = raw?.positionTolerance ?? 0.015
  const velocityTolerance = raw?.velocityTolerance ?? 0.05
  const maxDurationS = raw?.maxDurationS ?? 30
  const maxTicks = raw?.maxTicks ?? 1500
  const keepAliveWhileIdle = raw?.keepAliveWhileIdle ?? true
  const idleTimeoutMs = raw?.idleTimeoutMs ?? 15000
  if (!isFiniteNumber(maxVelocity) || maxVelocity <= 0 || maxVelocity > 20) throw new Error('REALTIME_STREAM_LIMIT_INVALID: maxVelocity')
  if (!isFiniteNumber(maxAcceleration) || maxAcceleration <= 0 || maxAcceleration > 200) throw new Error('REALTIME_STREAM_LIMIT_INVALID: maxAcceleration')
  if (!isFiniteNumber(maxJerk) || maxJerk <= 0 || maxJerk > 2000) throw new Error('REALTIME_STREAM_LIMIT_INVALID: maxJerk')
  if (!isFiniteNumber(tickDtS) || tickDtS < 0.005 || tickDtS > 0.1) throw new Error('REALTIME_STREAM_LIMIT_INVALID: tickDtS must be in [0.005, 0.1]')
  if (!isFiniteNumber(positionTolerance) || positionTolerance <= 0 || positionTolerance > 1) throw new Error('REALTIME_STREAM_LIMIT_INVALID: positionTolerance')
  if (!isFiniteNumber(velocityTolerance) || velocityTolerance <= 0 || velocityTolerance > 10) throw new Error('REALTIME_STREAM_LIMIT_INVALID: velocityTolerance')
  if (!isFiniteNumber(maxDurationS) || maxDurationS < 0.5 || maxDurationS > 120) throw new Error('REALTIME_STREAM_LIMIT_INVALID: maxDurationS must be in [0.5, 120]')
  if (!Number.isInteger(maxTicks) || maxTicks < 1 || maxTicks > 10000) throw new Error('REALTIME_STREAM_LIMIT_INVALID: maxTicks must be in [1, 10000]')
  if (!isFiniteNumber(idleTimeoutMs) || idleTimeoutMs < 50 || idleTimeoutMs > 60000) throw new Error('REALTIME_STREAM_LIMIT_INVALID: idleTimeoutMs')
  return { maxVelocity, maxAcceleration, maxJerk, tickDtS, positionTolerance, velocityTolerance, maxDurationS, maxTicks, keepAliveWhileIdle, idleTimeoutMs }
}

interface InternalStream {
  readonly streamId: string
  readonly sessionId: string
  readonly worldId: string
  readonly generation: number
  readonly robotId: string
  readonly jointNames: string[]
  readonly gripperJointNames: string[]
  readonly ranges: Array<readonly [number, number] | undefined>
  readonly partialJointVector: boolean
  readonly timestepS: number
  readonly sceneRevision: number
  readonly clockMode: 'realtime' | 'manual'
  readonly sim: SimWorlds
  readonly limits: ReturnType<typeof resolveLimits>
  readonly visualServo?: VisualServoConfig
  readonly visualCallback?: VisualServoCallback
  readonly startedAtMs: number
  readonly abort: AbortController
  readonly unsubscribeStop?: () => void

  state: RealtimeStreamState
  measured: number[]
  measuredVelocity: number[] | null
  lastActionId?: string
  axes: OtgAxisState[]
  targetPositions: number[]
  activePhase: RealtimeStreamChunk | null
  queue: RealtimeStreamChunk[]
  completedPhases: number
  tickCount: number
  stepIndex: number | null
  frameId: string
  simTime: number | null
  redirectCount: number
  pendingRedirectAtMs: number | null
  lastRedirectLatencyMs: number | null
  visualCorrectionCount: number
  lastVisualSource: string | null
  targetReached: boolean
  graspAnomaly: RealtimeStreamStatus['graspAnomaly']
  stopReason: string | null
  lastError: string | null
  wake: (() => void) | null
  done: Promise<void>
}

export function readObservedJoints(frame: Frame, robotId: string, jointNames: readonly string[]): number[] {
  const entity = frame.entities.find(item => item.entityId === robotId)
  const joints = entity?.joints
  if (!joints) throw new Error('JOINT_OBSERVATION_MISSING: 需要当前机器人的实测关节状态')
  return jointNames.map(name => {
    const idx = joints.names.indexOf(name)
    const value = idx >= 0 ? joints.positions[idx] : undefined
    if (!isFiniteNumber(value)) throw new Error(`JOINT_OBSERVATION_MISSING: 缺少关节 ${name} 的实测值`)
    return value
  })
}

function velocities(frame: Frame, robotId: string, names: string[]): number[] | null {
  const joints = frame.entities.find(e => e.entityId === robotId)?.joints
  if (!joints?.velocities) return null
  const result = names.map(name => joints.velocities![joints.names.indexOf(name)])
  return result.every(isFiniteNumber) ? result : null
}

function updateMeasurements(stream: InternalStream, frame: Frame) {
  if(frame.worldStatus && !['ready','running'].includes(frame.worldStatus))throw Error('REALTIME_STREAM_WORLD_NOT_RUNNING')
  if (frame.worldId !== stream.worldId || frame.generation !== stream.generation || frame.sceneRevision !== stream.sceneRevision) {
    throw new Error('STALE_GENERATION: 实测帧与当前世界、代次或场景版本不一致')
  }
  stream.measured = readObservedJoints(frame, stream.robotId, stream.jointNames)
  stream.measuredVelocity = velocities(frame, stream.robotId, stream.jointNames)
  stream.stepIndex = frame.stepIndex
  stream.frameId = frame.frameId
  stream.simTime = frame.simTime
}

function snapshotOf(stream: InternalStream): RealtimeStreamStatus {
  const currentPositions = [...stream.measured]
  const currentVelocities = stream.measuredVelocity?.slice() ?? null
  const maxJointError = stream.targetPositions.reduce(
    (max, target, i) => Math.max(max, Math.abs(target - (currentPositions[i] ?? 0))),
    0,
  )
  return {
    streamId: stream.streamId,
    sessionId: stream.sessionId,
    worldId: stream.worldId,
    generation: stream.generation,
    robotId: stream.robotId,
    jointNames: [...stream.jointNames],
    state: stream.state,
    activePhaseLabel: stream.activePhase?.label ?? null,
    activePhaseKind: stream.activePhase?.kind ?? null,
    completedPhases: stream.completedPhases,
    queueLength: stream.queue.length,
    tickCount: stream.tickCount,
    stepIndex: stream.stepIndex,
    frameId: stream.frameId,
    simTime: stream.simTime,
    elapsedMs: Math.round((performance.now() - stream.startedAtMs) * 100) / 100,
    redirectCount: stream.redirectCount,
    lastRedirectLatencyMs: stream.lastRedirectLatencyMs,
    visualCorrectionCount: stream.visualCorrectionCount,
    lastVisualSource: stream.lastVisualSource,
    currentPositions,
    currentVelocities,
    plannedPositions: stream.axes.map(a => a.position),
    targetPositions: [...stream.targetPositions],
    maxJointError,
    targetReached: stream.targetReached,
    graspAnomaly: stream.graspAnomaly,
    stopReason: stream.stopReason,
    lastError: stream.lastError,
    zeroOracle: true,
  }
}

/**
 * Session-scoped owner for active full-duplex real-time robot streams.
 * Enforces one active stream per `(sessionId, worldId, robotId)`, strict generation checks,
 * zero cross-session bleed, and deterministic teardown on plugin unload.
 */
export class RealtimeStreamRegistry {
  private readonly streams = new Map<string, InternalStream>()
  private readonly robotLocks = new Map<string, string>()

  private lockKey(sessionId: string, worldId: string, robotId: string): string {
    return JSON.stringify([sessionId, worldId, robotId])
  }

  active(sessionId: string, worldId: string, robotId: string) {
    return this.robotLocks.has(this.lockKey(sessionId, worldId, robotId))
  }

  private wake(stream: InternalStream): void {
    const fn = stream.wake
    stream.wake = null
    fn?.()
  }

  private waitWakeOrDelay(stream: InternalStream, ms: number): Promise<void> {
    if (stream.abort.signal.aborted) return Promise.resolve()
    return new Promise(resolve => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        stream.abort.signal.removeEventListener('abort', finish)
        if (stream.wake === finish) stream.wake = null
        resolve()
      }
      const timer = setTimeout(finish, ms)
      stream.wake = finish
      stream.abort.signal.addEventListener('abort', finish, { once: true })
    })
  }

  async start(
    sessionId: string,
    sim: SimWorlds,
    input: RealtimeStreamStartInput,
    visualCallback?: VisualServoCallback,
    guard?: () => void,
  ): Promise<RealtimeStreamStatus> {
    if (!sessionId) throw new Error('SESSION_REQUIRED: real-time stream requires an active session')
    const worlds = await sim.listWorlds()
    const world = worlds.find(w => w.worldId === input.worldId)
    if (!world || !['ready', 'running'].includes(world.status)) {
      throw new Error('WORLD_REQUIRED: 先为当前场景调用 sim_open 启动可用物理世界')
    }
    if (world.worldGeneration !== input.expectedGeneration) {
      throw new Error(`STALE_GENERATION: expected ${input.expectedGeneration}, actual ${world.worldGeneration}`)
    }
    const lockKey = this.lockKey(sessionId, input.worldId, input.robotId)
    if (this.robotLocks.has(lockKey)) throw new Error('REALTIME_STREAM_ALREADY_ACTIVE')
    const description = await sim.describe(input.worldId, input.robotId)
    if (description.entityId !== input.robotId || description.expectedGeneration !== input.expectedGeneration) throw new Error('STALE_GENERATION')
    const gripperJointNames = gripperJointNamesOf(description)
    const gripperSet = new Set(gripperJointNames)
    const jointNames = input.jointNames?.length
      ? [...input.jointNames]
      : description.controlledJointNames.filter(name => !gripperSet.has(name))
    if (!jointNames.length) {
      throw new Error('REALTIME_STREAM_NO_JOINTS: 机器人没有可控关节')
    }
    for (const name of jointNames) {
      if (!description.controlledJointNames.includes(name)) {
        throw new Error(`REALTIME_STREAM_UNKNOWN_JOINT: ${name} 不在 controlledJointNames 内`)
      }
    }
    if (world.clock === 'manual' && (!isFiniteNumber(world.timestepS) || world.timestepS <= 0)) throw new Error('REALTIME_STREAM_TIMESTEP_REQUIRED')
    if (new Set(jointNames).size !== jointNames.length) throw new Error('REALTIME_STREAM_DUPLICATE_JOINT')
    const isSubset = jointNames.length < description.controlledJointNames.length
    const partialJointVector = input.partialJointVector === true
    if (isSubset && !partialJointVector) {
      throw new Error('REALTIME_STREAM_PARTIAL_OPTIN_REQUIRED: 驱动受控关节子集需显式 partialJointVector=true')
    }

    const limits = resolveLimits(input.limits)
    validateChunk(input.target, jointNames.length)
    const queue = (input.queue ?? []).map(chunk => {
      validateChunk(chunk, jointNames.length)
      return chunk
    })

    const initialFrame = await sim.observe(input.worldId, { entityIds: [input.robotId], sensors: true })
    if (initialFrame.generation !== input.expectedGeneration) {
      throw new Error(`STALE_OBSERVATION: expected ${input.expectedGeneration}, actual ${initialFrame.generation}`)
    }
    if (initialFrame.worldId !== input.worldId || initialFrame.sceneRevision === undefined || initialFrame.sceneRevision !== world.appliedSceneRevision) throw new Error('REALTIME_STREAM_WORLD_MISMATCH')
    const startPositions = readObservedJoints(initialFrame, input.robotId, jointNames)
    const rangeMap = new Map(description.joints.map(j => [j.name, j.range]))
    const ranges = jointNames.map(name => rangeMap.get(name))

    const streamId = input.streamId?.trim() || `stream-${randomUUID()}`
    if (this.streams.has(streamId)) throw new Error(`REALTIME_STREAM_ID_COLLISION: ${streamId}`)

    // 读取描述和初始帧期间可能已被停止，或由另一条请求取得同一实例的控制权。
    guard?.()
    if (this.robotLocks.has(lockKey)) throw new Error('REALTIME_STREAM_ALREADY_ACTIVE')
    const abort = new AbortController()
    const initialTargets = input.target.kind === 'joint'
      ? input.target.positions.map((p, i) => ranges[i] ? clamp(p, ranges[i]![0], ranges[i]![1]) : p)
      : [...startPositions]

    const stream: InternalStream = {
      streamId,
      sessionId,
      worldId: input.worldId,
      generation: input.expectedGeneration,
      robotId: input.robotId,
      jointNames,
      gripperJointNames,
      ranges,
      partialJointVector,
      clockMode: world.clock ?? 'realtime',
      timestepS: world.timestepS ?? limits.tickDtS,
      sceneRevision: initialFrame.sceneRevision,
      measured: startPositions,
      measuredVelocity: velocities(initialFrame, input.robotId, jointNames),
      sim,
      limits,
      visualServo: input.visualServo,
      visualCallback,
      startedAtMs: performance.now(),
      abort,
      state: 'running',
      axes: startPositions.map(position => ({ position, velocity: 0, acceleration: 0 })),
      targetPositions: initialTargets,
      activePhase: input.target,
      queue,
      completedPhases: 0,
      tickCount: 0,
      stepIndex: initialFrame.stepIndex,
      frameId: initialFrame.frameId,
      simTime: initialFrame.simTime,
      redirectCount: 0,
      pendingRedirectAtMs: null,
      lastRedirectLatencyMs: null,
      visualCorrectionCount: 0,
      lastVisualSource: null,
      targetReached: false,
      graspAnomaly: null,
      stopReason: null,
      lastError: null,
      wake: null,
      done: Promise.resolve(),
    }

    const unsubscribeStop = sim.subscribeStops?.(input.worldId, selection => {
      if (selection.expectedGeneration !== undefined && selection.expectedGeneration !== stream.generation) return
      if (selection.entityIds?.length && !selection.entityIds.includes(stream.robotId)) return
      if (selection.actionId && selection.actionId !== stream.lastActionId) return
      if (stream.state === 'running' || stream.state === 'holding' || stream.state === 'recovery-required') {
        stream.stopReason = 'EXTERNAL_SIM_STOP'
        stream.state = 'stopped'
        stream.abort.abort(new Error('EXTERNAL_SIM_STOP'))
        this.wake(stream)
      }
    })
    ;(stream as { unsubscribeStop?: () => void }).unsubscribeStop = unsubscribeStop

    // 不保留无限个已结束的动作循环。
    const old = [...this.streams.values()].filter(s => s.sessionId === sessionId && !this.active(sessionId, s.worldId, s.robotId))
    for (const prior of old.slice(0, -31)) this.streams.delete(prior.streamId)
    this.streams.set(streamId, stream)
    this.robotLocks.set(lockKey, streamId)
    stream.done = this.runLoop(stream, lockKey)
    return snapshotOf(stream)
  }

  /** Mid-flight intent redirect: preempts active target smoothly from live velocity/acceleration. */
  redirect(sessionId: string, input: RealtimeStreamRedirectInput): RealtimeStreamStatus {
    const stream = this.requireOwned(sessionId, input.streamId)
    if (input.expectedGeneration !== undefined && input.expectedGeneration !== stream.generation) {
      throw new Error(`STALE_GENERATION: stream generation is ${stream.generation}, got ${input.expectedGeneration}`)
    }
    if (stream.state !== 'running' && stream.state !== 'holding' && stream.state !== 'recovery-required') {
      throw new Error(`REALTIME_STREAM_NOT_ACTIVE: cannot redirect stream in state ${stream.state}`)
    }
    if (!this.active(sessionId, stream.worldId, stream.robotId) || this.robotLocks.get(this.lockKey(sessionId, stream.worldId, stream.robotId)) !== stream.streamId) throw new Error('REALTIME_STREAM_NOT_ACTIVE')
    validateChunk(input.target, stream.jointNames.length)
    const nextTail = (input.queue ?? []).map(chunk => {
      validateChunk(chunk, stream.jointNames.length)
      return chunk
    })

    stream.pendingRedirectAtMs = performance.now()
    stream.redirectCount += 1
    stream.activePhase = input.target
    if (input.target.kind === 'joint') {
      stream.targetPositions = input.target.positions.map((p, i) =>
        stream.ranges[i] ? clamp(p, stream.ranges[i]![0], stream.ranges[i]![1]) : p,
      )
    }
    if (input.replaceQueue ?? true) {
      stream.queue = nextTail
    } else if (nextTail.length) {
      stream.queue.push(...nextTail)
    }
    stream.targetReached = false
    stream.graspAnomaly = null
    stream.state = 'running'
    this.wake(stream)
    return snapshotOf(stream)
  }

  /** Append streaming action chunks to a live full-duplex pipeline without interrupting motion. */
  push(sessionId: string, input: RealtimeStreamPushInput): RealtimeStreamStatus {
    const stream = this.requireOwned(sessionId, input.streamId)
    if (input.expectedGeneration !== undefined && input.expectedGeneration !== stream.generation) {
      throw new Error(`STALE_GENERATION: stream generation is ${stream.generation}, got ${input.expectedGeneration}`)
    }
    if (stream.state !== 'running' && stream.state !== 'holding') {
      throw new Error(`REALTIME_STREAM_NOT_ACTIVE: cannot push to stream in state ${stream.state}`)
    }
    if (!Array.isArray(input.chunks) || !input.chunks.length) {
      throw new Error('REALTIME_STREAM_EMPTY_PUSH')
    }
    for (const chunk of input.chunks) validateChunk(chunk, stream.jointNames.length)
    stream.queue.push(...input.chunks)
    if (stream.state === 'holding') {
      stream.state = 'running'
      this.wake(stream)
    }
    return snapshotOf(stream)
  }

  status(sessionId: string, streamId: string): RealtimeStreamStatus {
    return snapshotOf(this.requireOwned(sessionId, streamId))
  }

  list(sessionId: string): RealtimeStreamStatus[] {
    return [...this.streams.values()]
      .filter(stream => stream.sessionId === sessionId)
      .map(snapshotOf)
  }

  async stop(sessionId: string, streamId: string, reason = 'USER_STOP'): Promise<RealtimeStreamStatus> {
    const stream = this.requireOwned(sessionId, streamId)
    if (stream.state === 'running' || stream.state === 'holding' || stream.state === 'recovery-required') {
      stream.stopReason = reason
      stream.state = 'stopped'
      stream.abort.abort(new Error(reason))
      this.wake(stream)
    }
    await stream.done
    return snapshotOf(stream)
  }

  async wait(sessionId: string, streamId: string): Promise<RealtimeStreamStatus> {
    const stream = this.requireOwned(sessionId, streamId)
    await stream.done
    return snapshotOf(stream)
  }

  async disposeAll(): Promise<void> {
    const active = [...this.streams.values()]
    for (const stream of active) {
      if (stream.state === 'running' || stream.state === 'holding' || stream.state === 'recovery-required') {
        stream.stopReason = 'PLUGIN_DISPOSED'
        stream.state = 'stopped'
        stream.abort.abort(new Error('PLUGIN_DISPOSED'))
        this.wake(stream)
      }
    }
    await Promise.allSettled(active.map(stream => stream.done))
    this.streams.clear()
    this.robotLocks.clear()
  }

  private requireOwned(sessionId: string, streamId: string): InternalStream {
    const stream = this.streams.get(streamId)
    if (!stream || stream.sessionId !== sessionId) {
      throw new Error(`REALTIME_STREAM_NOT_FOUND: ${streamId}`)
    }
    return stream
  }

  private async runLoop(stream: InternalStream, lockKey: string): Promise<void> {
    const { limits } = stream
    const deadlineMs = stream.startedAtMs + limits.maxDurationS * 1000
    let idleSinceMs: number | null = null
    let dwellRemainingS = 0
    let revision = 0

    try {
      while (!stream.abort.signal.aborted) {
        if (stream.tickCount >= limits.maxTicks || performance.now() >= deadlineMs) {
          stream.stopReason = 'BUDGET_EXHAUSTED'
          stream.state = 'stopped'
          stream.targetReached = false
          break
        }

        if (stream.state === 'recovery-required') {
          await this.waitWakeOrDelay(stream, 50)
          continue
        }
        if (revision !== stream.redirectCount) {
          revision = stream.redirectCount
          dwellRemainingS = 0
          idleSinceMs = null
        }
        // Advance queue when no active phase is running
        if (!stream.activePhase) {
          const next = stream.queue.shift() ?? null
          if (next) {
            idleSinceMs = null
            dwellRemainingS = 0
            stream.activePhase = next
            stream.targetReached = false
            stream.state = 'running'
            if (next.kind === 'joint') {
              stream.targetPositions = next.positions.map((p, i) =>
                stream.ranges[i] ? clamp(p, stream.ranges[i]![0], stream.ranges[i]![1]) : p,
              )
            }
          } else if (!limits.keepAliveWhileIdle) {
            stream.state = 'completed'
            break
          } else {
            stream.state = 'holding'
            idleSinceMs ??= performance.now()
            if (performance.now() - idleSinceMs >= limits.idleTimeoutMs) {
              stream.state = 'completed'
              break
            }
            await this.waitWakeOrDelay(stream, Math.min(50, limits.idleTimeoutMs))
            continue
          }
        }

        const phase = stream.activePhase
        if (!phase) continue

        if (phase.kind === 'gripper') {
          const actionId = `${stream.streamId}:grip:${stream.tickCount}`
          stream.lastActionId = actionId
          const receipt = await stream.sim.execute(stream.worldId, {
            actionId,
            expectedGeneration: stream.generation,
            kind: 'gripper',
            entityId: stream.robotId,
            widthM: phase.widthM,
            durationS: phase.durationS ?? 0.35,
          }, stream.abort.signal)
          stream.abort.signal.throwIfAborted()
          if (receipt.status !== 'completed') throw new Error(`REALTIME_STREAM_GRIPPER_FAILED: ${receipt.reason ?? receipt.status}`)
          if (revision !== stream.redirectCount) continue
          if (stream.pendingRedirectAtMs !== null) {
            stream.lastRedirectLatencyMs = Math.round((performance.now() - stream.pendingRedirectAtMs) * 100) / 100
            stream.pendingRedirectAtMs = null
          }
          stream.tickCount += 1
          const obs = await stream.sim.observe(stream.worldId, { entityIds: [stream.robotId], sensors: true })
          stream.abort.signal.throwIfAborted()
          updateMeasurements(stream, obs)
          if (revision !== stream.redirectCount) continue

          // Empty-grasp guard: check real measured gripper joint width if configured
          if (phase.emptyGraspThresholdM !== undefined && stream.gripperJointNames.length > 0) {
            const gripperPositions = readObservedJoints(obs, stream.robotId, stream.gripperJointNames)
            const measuredWidthM = gripperPositions.reduce((sum, v) => sum + Math.abs(v), 0)
            if (measuredWidthM < phase.emptyGraspThresholdM) {
              stream.graspAnomaly = {
                kind: 'empty-grasp',
                measuredWidthM,
                thresholdM: phase.emptyGraspThresholdM,
                stepIndex: obs.stepIndex,
              }
              stream.activePhase = null
              stream.queue = []
              stream.state = 'recovery-required'
              if (!limits.keepAliveWhileIdle) break
              await this.waitWakeOrDelay(stream, Math.min(50, limits.idleTimeoutMs))
              continue
            }
          }

          if (receipt.effect?.targetReached === false) throw new Error('REALTIME_STREAM_GRIPPER_NOT_REACHED')
          stream.completedPhases += 1
          stream.activePhase = null
          continue
        }

        // Mid-speed clock: optional zero-oracle visual servoing update
        const servoPeriod = Math.max(1, stream.visualServo?.everyTicks ?? 5)
        if (stream.visualCallback && stream.tickCount > 0 && stream.tickCount % servoPeriod === 0) {
          const visual = await stream.visualCallback({
            worldId: stream.worldId,
            generation: stream.generation,
            robotId: stream.robotId,
            jointNames: stream.jointNames,
            currentPositions: [...stream.measured],
            targetPositions: stream.targetPositions,
            stepIndex: stream.stepIndex ?? 0,
            signal: stream.abort.signal,
          })
          stream.abort.signal.throwIfAborted()
          if (revision !== stream.redirectCount) continue
          if (visual && visual.worldId === stream.worldId && visual.generation === stream.generation) {
            const updated = applyVisualServoDelta(stream.targetPositions, visual.jointDelta, stream.ranges, stream.visualServo)
            if (updated.applied) {
              stream.targetPositions = updated.nextTargets
              stream.visualCorrectionCount += 1
              stream.lastVisualSource = visual.source ?? `step:${visual.stepIndex}`
            }
          }
        }

        // Fast clock: single bounded-jerk C² OTG step across all controlled axes
        let allSettled = true
        const nextAxes: OtgAxisState[] = []
        for (let i = 0; i < stream.jointNames.length; i++) {
          const stepped = stepBoundedJerkOtg(
            stream.axes[i]!,
            stream.targetPositions[i]!,
            limits.tickDtS,
            {
              maxVelocity: limits.maxVelocity,
              maxAcceleration: limits.maxAcceleration,
              maxJerk: limits.maxJerk,
              range: stream.ranges[i],
            },
            limits.positionTolerance,
            limits.velocityTolerance,
          )
          nextAxes.push(stepped.state)
          if (!stepped.settled) allSettled = false
        }
        stream.axes = nextAxes

        // Measure redirect latency at the exact tick where the redirected target enters execution
        if (stream.pendingRedirectAtMs !== null) {
          stream.lastRedirectLatencyMs = Math.round((performance.now() - stream.pendingRedirectAtMs) * 100) / 100
          stream.pendingRedirectAtMs = null
        }

        // Dispatch micro-step to the real SimWorlds owner
        const commandedPositions = nextAxes.map(axis => axis.position)
        const actionId = `${stream.streamId}:tick:${stream.tickCount}`
        stream.lastActionId = actionId
        const receipt = stream.clockMode === 'manual'
          ? await stream.sim.execute(stream.worldId, {
            actionId,
            expectedGeneration: stream.generation,
            kind: 'control',
            entityId: stream.robotId,
            jointNames: stream.jointNames,
            positions: commandedPositions,
            stepCount: Math.max(1, Math.round(limits.tickDtS / stream.timestepS)),
          }, stream.abort.signal)
          : await stream.sim.execute(stream.worldId, {
            actionId,
            expectedGeneration: stream.generation,
            kind: 'trajectory',
            entityId: stream.robotId,
            jointNames: stream.jointNames,
            points: [{ timeS: limits.tickDtS, positions: commandedPositions }],
            tolerance: limits.positionTolerance,
            settleTimeS: 0,
            ...(stream.partialJointVector ? { partialJointVector: true } : {}),
          }, stream.abort.signal)

        stream.abort.signal.throwIfAborted()
        if (receipt.status !== 'completed') {
          throw new Error(`REALTIME_STREAM_STEP_FAILED: ${receipt.reason ?? receipt.status}`)
        }
        stream.tickCount += 1

        // Read back real proprioception (zero-oracle: only robot's own joints)
        const obs = await stream.sim.observe(stream.worldId, { entityIds: [stream.robotId], sensors: true })
        stream.abort.signal.throwIfAborted()
        updateMeasurements(stream, obs)
        if (revision !== stream.redirectCount) continue
        const measured = stream.measured
        const measuredSettled = measured.every((pos, i) => Math.abs(stream.targetPositions[i]! - pos) <= limits.positionTolerance)
          && (!stream.measuredVelocity || stream.measuredVelocity.every(v => Math.abs(v) <= limits.velocityTolerance))
        // 不能用滞后的实测位置跳改参考轨迹的单一分量，否则旧速度与加速度会导致反复超调。
        // 位置和速度须同时实测到位，未收敛由时间/步数预算终止。
        if (allSettled && measuredSettled) {
          const requiredHold = phase.holdS ?? 0
          if (requiredHold > 0 && dwellRemainingS < requiredHold) {
            dwellRemainingS += limits.tickDtS
            continue
          }
          stream.targetReached = true
          stream.completedPhases += 1
          stream.activePhase = null
          dwellRemainingS = 0
        }
      }
    } catch (error) {
      if (!stream.abort.signal.aborted) {
        stream.state = 'faulted'
        stream.lastError = error instanceof Error ? error.message : String(error)
      }
    } finally {
      stream.unsubscribeStop?.()
      if (stream.state !== 'completed' && stream.stopReason !== 'EXTERNAL_SIM_STOP' && stream.lastActionId) {
        try {
          await stream.sim.stop(stream.worldId, { entityIds: [stream.robotId], expectedGeneration: stream.generation })
        } catch (error) {
          stream.state = 'faulted'
          stream.lastError = [stream.lastError, 'CONTROL_STOP_UNCONFIRMED: ' + String(error)].filter(Boolean).join(' / ')
        }
      }
      if (this.robotLocks.get(lockKey) === stream.streamId) {
        this.robotLocks.delete(lockKey)
      }
    }
  }
}
