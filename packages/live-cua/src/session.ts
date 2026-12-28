/**
 * Freefall + DeskDive-style real-time continuous Computer Use session manager.
 *
 * Capabilities:
 *  - Continuous background JPEG/PNG frame capture into a bounded in-memory ring buffer with SHA-256 change detection.
 *  - Freefall 4-mode safety gate (`dry-run` default | `guide` | `background` | `drive`) + DeskDive destructive confirmation gate.
 *  - Freefall line-oriented command DSL (`lines`) + normalized coordinates (`pixel` | `unit` [0..1] | `norm1000` [0..1000]).
 *  - Freefall semantic pointing (`point`), zero-side-effect screen decisions (`decide`), and task queue (`runTask` / `taskStatus` / `listTasks`).
 *  - DeskDive generation/fresh-frame stale guard + millisecond mid-flight preemption (`steer` / `stop`).
 *  - Strict session isolation (`sessionId`), mandatory explicit scope, bounded budgets, and deterministic teardown.
 */
import { createHash, randomUUID } from 'node:crypto'
import { parseDslLines, type CoordSpace } from './dsl.ts'
import { evaluateBurstSafety, type LiveCuaMode } from './safety.ts'
import type {
  LiveCuaAction,
  LiveCuaActionStepResult,
  LiveCuaBurstResult,
  LiveCuaDecisionAnswer,
  LiveCuaDecisionQuestion,
  LiveCuaDriver,
  LiveCuaFrame,
  LiveCuaFrameSummary,
  LiveCuaScope,
  LiveCuaSessionState,
  LiveCuaSessionStatus,
  LiveCuaStreamConfig,
  LiveCuaTaskRecord,
  LiveCuaWindowInfo,
} from './types.ts'

export interface LiveCuaStartInput {
  scope: LiveCuaScope
  /** Explicit safety mode; defaults to 'dry-run' (no OS input until 'background' or 'drive' is selected). */
  mode?: LiveCuaMode
  instruction?: string
  config?: LiveCuaStreamConfig
  streamId?: string
  includeImage?: boolean
}

export interface LiveCuaObserveInput {
  streamId: string
  /** Force an immediate fresh capture instead of reading the latest ring-buffer frame. */
  fresh?: boolean
  /** Include base64 image payload for VLM visual consumption (default true). */
  includeImage?: boolean
  /** Include focused window metadata if driver supports it (default true). */
  includeFocusedWindow?: boolean
}

export interface LiveCuaActInput {
  streamId: string
  /** Structured actions (provide `actions`, `lines`, or both). */
  actions?: LiveCuaAction[]
  /** Freefall / OpenSkydive command lines (e.g. `["click 500 320", "type \"hello\"", "key Return"]`). */
  lines?: string[]
  /** Coordinate space for DSL `lines` (`pixel` default, `unit` [0..1], `norm1000` [0..1000]). */
  coordSpace?: CoordSpace
  /** Optional DeskDive-style expected generation guard. */
  expectedGenerationId?: number
  /** Optional explicit confirmation for destructive actions flagged by the safety gate. */
  confirmDestructive?: boolean
  /** Use driver native `run_batch` as a single atomic IPC round-trip (faster, non-preemptible mid-batch). Default false. */
  atomicBatch?: boolean
  /** Capture a fresh frame after the burst to verify screen change (default true). */
  verifyScreenChange?: boolean
  /** Include post-burst image payload for VLM visual readback (default true). */
  includeImage?: boolean
}

export interface LiveCuaPointInput {
  streamId: string
  instruction: string
  role?: string
  confirmDestructive?: boolean
  includeImage?: boolean
}

export interface LiveCuaDecideInput {
  streamId: string
  questions: LiveCuaDecisionQuestion[]
  /** Capture a fresh frame before evaluating (default false). */
  fresh?: boolean
}

export interface LiveCuaRunTaskInput {
  streamId: string
  text: string
  mode?: LiveCuaMode
  actions?: LiveCuaAction[]
  lines?: string[]
  coordSpace?: CoordSpace
  confirmDestructive?: boolean
}

export interface LiveCuaSteerInput {
  streamId: string
  /** Updated natural-language steering instruction or goal change. */
  instruction?: string
  /** Optional updated target scope for subsequent frames and actions. */
  scope?: LiveCuaScope
  /** Optional immediate replacement actions or DSL lines to run right after preempting any active burst. */
  actions?: LiveCuaAction[]
  lines?: string[]
  coordSpace?: CoordSpace
  confirmDestructive?: boolean
  includeImage?: boolean
}

export type LiveCuaDriverFactory = () => LiveCuaDriver

const VALID_MODES: ReadonlySet<string> = new Set(['dry-run', 'guide', 'background', 'drive'])

const sha256Base64 = (dataBase64: string): string =>
  createHash('sha256').update(Buffer.from(dataBase64, 'base64')).digest('hex')

function validateMode(mode: unknown): LiveCuaMode {
  if (mode === undefined) return 'dry-run'
  if (typeof mode !== 'string' || !VALID_MODES.has(mode)) {
    throw new Error(`LIVE_CUA_INVALID_MODE: expected one of dry-run, guide, background, drive; got ${String(mode)}`)
  }
  return mode as LiveCuaMode
}

function validateScope(scope: LiveCuaScope | undefined): LiveCuaScope {
  if (!scope || typeof scope !== 'object') {
    throw new Error('LIVE_CUA_SCOPE_REQUIRED: must specify windowId, appId, title, monitor, or fullScreen=true')
  }
  const hasWindowTarget = scope.windowId !== undefined || Boolean(scope.appId?.trim()) || Boolean(scope.title?.trim())
  const hasMonitor = scope.monitor !== undefined
  if (hasWindowTarget && hasMonitor) {
    throw new Error('LIVE_CUA_SCOPE_CONFLICT: monitor cannot be combined with a window target')
  }
  if (!hasWindowTarget && !hasMonitor && scope.fullScreen !== true) {
    throw new Error('LIVE_CUA_SCOPE_REQUIRED: must specify windowId, appId, title, monitor, or explicit fullScreen=true')
  }
  if (scope.monitor !== undefined && (!Number.isInteger(scope.monitor) || scope.monitor < 0)) {
    throw new Error('LIVE_CUA_SCOPE_INVALID: monitor must be a non-negative integer')
  }
  if (scope.windowId !== undefined && (!Number.isInteger(scope.windowId) || scope.windowId < 0)) {
    throw new Error('LIVE_CUA_SCOPE_INVALID: windowId must be a non-negative integer')
  }
  return {
    ...(scope.windowId !== undefined ? { windowId: scope.windowId } : {}),
    ...(scope.appId?.trim() ? { appId: scope.appId.trim() } : {}),
    ...(scope.title?.trim() ? { title: scope.title.trim() } : {}),
    ...(scope.monitor !== undefined ? { monitor: scope.monitor } : {}),
    ...(scope.fullScreen ? { fullScreen: true } : {}),
  }
}

function resolveConfig(raw: LiveCuaStreamConfig | undefined) {
  const fps = raw?.fps ?? 2
  const format = raw?.format ?? 'jpeg'
  const quality = raw?.quality ?? 72
  const maxWidth = raw?.maxWidth ?? 1280
  const maxHeight = raw?.maxHeight ?? 720
  const maxDurationS = raw?.maxDurationS ?? 120
  const maxBurstActions = raw?.maxBurstActions ?? 12
  const ringSize = raw?.ringSize ?? 8
  const raiseWindow = raw?.raiseWindow ?? false

  if (!(typeof fps === 'number' && Number.isFinite(fps) && fps >= 0.5 && fps <= 5)) {
    throw new Error('LIVE_CUA_CONFIG_INVALID: fps must be in [0.5, 5]')
  }
  if (format !== 'jpeg' && format !== 'png') {
    throw new Error('LIVE_CUA_CONFIG_INVALID: format must be jpeg or png')
  }
  if (!(Number.isInteger(quality) && quality >= 1 && quality <= 95)) {
    throw new Error('LIVE_CUA_CONFIG_INVALID: quality must be integer 1..95')
  }
  if (!(Number.isInteger(maxWidth) && maxWidth >= 320 && maxWidth <= 1920)) {
    throw new Error('LIVE_CUA_CONFIG_INVALID: maxWidth must be 320..1920')
  }
  if (!(Number.isInteger(maxHeight) && maxHeight >= 240 && maxHeight <= 1920)) {
    throw new Error('LIVE_CUA_CONFIG_INVALID: maxHeight must be 240..1920')
  }
  if (!(typeof maxDurationS === 'number' && Number.isFinite(maxDurationS) && maxDurationS >= 5 && maxDurationS <= 600)) {
    throw new Error('LIVE_CUA_CONFIG_INVALID: maxDurationS must be in [5, 600]')
  }
  if (!(Number.isInteger(maxBurstActions) && maxBurstActions >= 1 && maxBurstActions <= 30)) {
    throw new Error('LIVE_CUA_CONFIG_INVALID: maxBurstActions must be 1..30')
  }
  if (!(Number.isInteger(ringSize) && ringSize >= 2 && ringSize <= 16)) {
    throw new Error('LIVE_CUA_CONFIG_INVALID: ringSize must be 2..16')
  }
  return { fps, format, quality, maxWidth, maxHeight, maxDurationS, maxBurstActions, ringSize, raiseWindow }
}

function validateAction(action: LiveCuaAction): void {
  if (!action || typeof action !== 'object') throw new Error('LIVE_CUA_ACTION_INVALID')
  switch (action.kind) {
    case 'click':
      if (!Number.isFinite(action.x) || !Number.isFinite(action.y)) throw new Error('LIVE_CUA_CLICK_INVALID')
      return
    case 'point':
      if (typeof action.instruction !== 'string' || !action.instruction.trim()) throw new Error('LIVE_CUA_POINT_INVALID')
      return
    case 'type_text':
      if (typeof action.text !== 'string' || !action.text.length || action.text.length > 4000) {
        throw new Error('LIVE_CUA_TYPE_TEXT_INVALID')
      }
      return
    case 'press_key':
      if (typeof action.key !== 'string' || !action.key.trim()) throw new Error('LIVE_CUA_PRESS_KEY_INVALID')
      return
    case 'scroll':
      if (!['up', 'down', 'left', 'right'].includes(action.direction)) throw new Error('LIVE_CUA_SCROLL_INVALID')
      return
    case 'drag':
      if (![action.startX, action.startY, action.endX, action.endY].every(Number.isFinite)) {
        throw new Error('LIVE_CUA_DRAG_INVALID')
      }
      return
    case 'activate_window':
      return
    case 'sleep':
      if (!Number.isFinite(action.ms) || action.ms < 0 || action.ms > 10000) throw new Error('LIVE_CUA_SLEEP_INVALID')
      return
    default:
      throw new Error('LIVE_CUA_ACTION_KIND_UNSUPPORTED')
  }
}

function summarizeFrame(frame: LiveCuaFrame | undefined, nowMs = performance.now()): LiveCuaFrameSummary | null {
  if (!frame) return null
  return {
    seq: frame.seq,
    capturedAtMs: frame.capturedAtMs,
    ageMs: Math.max(0, Math.round((nowMs - frame.capturedAtMs) * 100) / 100),
    captureLatencyMs: frame.captureLatencyMs,
    mimeType: frame.mimeType,
    bytes: frame.bytes,
    sha256: frame.sha256,
    changed: frame.changed,
    ...(frame.width !== undefined ? { width: frame.width } : {}),
    ...(frame.height !== undefined ? { height: frame.height } : {}),
    ...(frame.caption ? { caption: frame.caption } : {}),
  }
}

interface InternalLiveCuaSession {
  readonly streamId: string
  readonly sessionId: string
  readonly driver: LiveCuaDriver
  readonly config: ReturnType<typeof resolveConfig>
  readonly startedAtMs: number
  readonly abort: AbortController

  state: LiveCuaSessionState
  mode: LiveCuaMode
  generationId: number
  freshFrameRequiredAfterSeq: number | null
  scope: LiveCuaScope
  instruction: string | null
  ring: LiveCuaFrame[]
  frameCount: number
  changedFrameCount: number
  captureInFlight: Promise<LiveCuaFrame> | null
  activeBurst: { id: string; abort: AbortController; done: Promise<void> } | null
  burstCount: number
  executedActionCount: number
  steerCount: number
  lastSteerLatencyMs: number | null
  nextTaskId: number
  tasks: Map<number, LiveCuaTaskRecord>
  stopReason: string | null
  lastError: string | null
  loopDone: Promise<void>
}

export class LiveCuaRegistry {
  private readonly sessions = new Map<string, InternalLiveCuaSession>()
  private readonly activeByOwner = new Map<string, string>()

  constructor(private readonly createDriver: LiveCuaDriverFactory) {}

  private isFreshFrameRequired(session: InternalLiveCuaSession): boolean {
    if (session.freshFrameRequiredAfterSeq === null) return false
    const latestSeq = session.ring[session.ring.length - 1]?.seq ?? 0
    return latestSeq <= session.freshFrameRequiredAfterSeq
  }

  private statusOf(session: InternalLiveCuaSession): LiveCuaSessionStatus {
    const now = performance.now()
    const elapsedMs = Math.max(0, now - session.startedAtMs)
    const elapsedS = elapsedMs / 1000
    const latest = session.ring[session.ring.length - 1]
    return {
      streamId: session.streamId,
      sessionId: session.sessionId,
      driverName: session.driver.name,
      platform: session.driver.platform,
      mode: session.mode,
      generationId: session.generationId,
      freshFrameRequired: this.isFreshFrameRequired(session),
      state: session.state,
      scope: { ...session.scope },
      instruction: session.instruction,
      fpsTarget: session.config.fps,
      fpsObserved: elapsedS > 0.1 ? Math.round((session.frameCount / elapsedS) * 100) / 100 : 0,
      frameCount: session.frameCount,
      changedFrameCount: session.changedFrameCount,
      ringBufferedFrames: session.ring.length,
      latestFrame: summarizeFrame(latest, now),
      activeBurstId: session.activeBurst?.id ?? null,
      burstCount: session.burstCount,
      executedActionCount: session.executedActionCount,
      steerCount: session.steerCount,
      lastSteerLatencyMs: session.lastSteerLatencyMs,
      taskCount: session.tasks.size,
      elapsedMs: Math.round(elapsedMs * 100) / 100,
      remainingBudgetS: Math.max(0, Math.round((session.config.maxDurationS - elapsedS) * 100) / 100),
      stopReason: session.stopReason,
      lastError: session.lastError,
    }
  }

  private requireOwned(sessionId: string, streamId: string): InternalLiveCuaSession {
    const session = this.sessions.get(streamId)
    if (!session || session.sessionId !== sessionId) {
      throw new Error(`LIVE_CUA_STREAM_NOT_FOUND: ${streamId}`)
    }
    return session
  }

  private resolveActionsFromInput(
    session: InternalLiveCuaSession,
    actions?: readonly LiveCuaAction[],
    lines?: readonly string[],
    coordSpace?: CoordSpace,
  ): LiveCuaAction[] {
    const resolved: LiveCuaAction[] = []
    if (actions?.length) {
      for (const a of actions) resolved.push(a)
    }
    if (lines?.length) {
      const latest = session.ring[session.ring.length - 1]
      const parsed = parseDslLines(lines, {
        coordSpace: coordSpace ?? 'pixel',
        frameWidth: latest?.width ?? session.config.maxWidth,
        frameHeight: latest?.height ?? session.config.maxHeight,
        defaultDelivery: session.mode === 'background' ? 'background' : undefined,
      })
      for (const item of parsed) resolved.push(item)
    }
    return resolved
  }

  private async captureOnce(session: InternalLiveCuaSession, signal?: AbortSignal): Promise<LiveCuaFrame> {
    if (session.captureInFlight) return session.captureInFlight
    const captureSignal = signal ? AbortSignal.any([session.abort.signal, signal]) : session.abort.signal
    const started = performance.now()
    const work = (async () => {
      const captured = await session.driver.captureFrame({
        scope: session.scope,
        format: session.config.format,
        quality: session.config.quality,
        maxWidth: session.config.maxWidth,
        maxHeight: session.config.maxHeight,
        raiseWindow: session.config.raiseWindow,
      }, captureSignal)
      const finished = performance.now()
      const hash = sha256Base64(captured.dataBase64)
      const previous = session.ring[session.ring.length - 1]
      const changed = !previous || previous.sha256 !== hash
      const seq = session.frameCount + 1
      const frame: LiveCuaFrame = {
        seq,
        capturedAtMs: finished,
        captureLatencyMs: Math.round((finished - started) * 100) / 100,
        mimeType: captured.mimeType,
        dataBase64: captured.dataBase64,
        bytes: Buffer.byteLength(captured.dataBase64, 'base64'),
        sha256: hash,
        changed,
        ...(captured.width !== undefined ? { width: captured.width } : {}),
        ...(captured.height !== undefined ? { height: captured.height } : {}),
        ...(captured.caption ? { caption: captured.caption } : {}),
      }
      session.frameCount = seq
      if (changed) session.changedFrameCount += 1
      session.ring.push(frame)
      while (session.ring.length > session.config.ringSize) session.ring.shift()
      if (session.freshFrameRequiredAfterSeq !== null && seq > session.freshFrameRequiredAfterSeq) {
        session.freshFrameRequiredAfterSeq = null
      }
      return frame
    })()
    session.captureInFlight = work
    try {
      return await work
    } finally {
      if (session.captureInFlight === work) session.captureInFlight = null
    }
  }

  private runCaptureLoop(session: InternalLiveCuaSession): Promise<void> {
    const intervalMs = Math.max(100, Math.round(1000 / session.config.fps))
    const deadlineMs = session.startedAtMs + session.config.maxDurationS * 1000

    return (async () => {
      try {
        while (!session.abort.signal.aborted) {
          if (performance.now() >= deadlineMs) {
            session.state = 'expired'
            session.stopReason = 'MAX_DURATION_REACHED'
            session.abort.abort(new Error('MAX_DURATION_REACHED'))
            break
          }
          await new Promise<void>(resolve => {
            const timer = setTimeout(() => {
              session.abort.signal.removeEventListener('abort', onAbort)
              resolve()
            }, intervalMs)
            const onAbort = () => {
              clearTimeout(timer)
              resolve()
            }
            session.abort.signal.addEventListener('abort', onAbort, { once: true })
          })
          if (session.abort.signal.aborted) break
          try {
            await this.captureOnce(session)
          } catch (error) {
            if (session.abort.signal.aborted) break
            session.lastError = error instanceof Error ? error.message : String(error)
          }
        }
      } finally {
        if (this.activeByOwner.get(session.sessionId) === session.streamId) {
          this.activeByOwner.delete(session.sessionId)
        }
        session.ring.length = 0
        await session.driver.dispose().catch(() => undefined)
      }
    })()
  }

  /** List desktop windows using either an active session driver or a short-lived ephemeral driver. */
  async listWindows(sessionId: string, streamId?: string, signal?: AbortSignal): Promise<LiveCuaWindowInfo[]> {
    const sig = signal ?? new AbortController().signal
    if (streamId) {
      const session = this.requireOwned(sessionId, streamId)
      return session.driver.listWindows ? session.driver.listWindows(sig) : []
    }
    const existingId = this.activeByOwner.get(sessionId)
    if (existingId) {
      const existing = this.sessions.get(existingId)
      if (existing && existing.state === 'running' && existing.driver.listWindows) {
        return existing.driver.listWindows(sig)
      }
    }
    const driver = this.createDriver()
    try {
      return driver.listWindows ? await driver.listWindows(sig) : []
    } finally {
      await driver.dispose().catch(() => undefined)
    }
  }

  async start(sessionId: string, input: LiveCuaStartInput): Promise<LiveCuaSessionStatus & { image?: { mediaType: 'image/jpeg' | 'image/png'; data: string } }> {
    if (!sessionId) throw new Error('SESSION_REQUIRED: live_cua_start requires an active session')
    const existingId = this.activeByOwner.get(sessionId)
    if (existingId) {
      const existing = this.sessions.get(existingId)
      if (existing && existing.state === 'running') {
        throw new Error(`LIVE_CUA_ALREADY_ACTIVE: session already has live stream ${existingId}; use live_cua_steer or live_cua_stop`)
      }
      this.activeByOwner.delete(sessionId)
    }
    const scope = validateScope(input.scope)
    const mode = validateMode(input.mode)
    const config = resolveConfig(input.config)
    const streamId = input.streamId?.trim() || `live-cua-${randomUUID()}`
    if (this.sessions.has(streamId)) throw new Error(`LIVE_CUA_STREAM_ID_COLLISION: ${streamId}`)

    const driver = this.createDriver()
    const abort = new AbortController()
    const session: InternalLiveCuaSession = {
      streamId,
      sessionId,
      driver,
      config,
      startedAtMs: performance.now(),
      abort,
      state: 'running',
      mode,
      generationId: 1,
      freshFrameRequiredAfterSeq: null,
      scope,
      instruction: input.instruction?.trim() || null,
      ring: [],
      frameCount: 0,
      changedFrameCount: 0,
      captureInFlight: null,
      activeBurst: null,
      burstCount: 0,
      executedActionCount: 0,
      steerCount: 0,
      lastSteerLatencyMs: null,
      nextTaskId: 1,
      tasks: new Map(),
      stopReason: null,
      lastError: null,
      loopDone: Promise.resolve(),
    }

    let firstFrame: LiveCuaFrame
    try {
      firstFrame = await this.captureOnce(session)
    } catch (error) {
      await driver.dispose().catch(() => undefined)
      throw error
    }

    this.sessions.set(streamId, session)
    this.activeByOwner.set(sessionId, streamId)
    session.loopDone = this.runCaptureLoop(session)

    const status = this.statusOf(session)
    return {
      ...status,
      ...(input.includeImage !== false ? { image: { mediaType: firstFrame.mimeType, data: firstFrame.dataBase64 } } : {}),
    }
  }

  /** Switch input mode while idle (Freefall `set_mode` semantics). */
  setMode(sessionId: string, streamId: string, mode: LiveCuaMode): LiveCuaSessionStatus {
    const session = this.requireOwned(sessionId, streamId)
    if (session.state !== 'running') {
      throw new Error(`LIVE_CUA_NOT_RUNNING: cannot change mode in state ${session.state}`)
    }
    if (session.activeBurst) {
      throw new Error('LIVE_CUA_BUSY: cannot change mode while a burst is running; call live_cua_stop or wait')
    }
    session.mode = validateMode(mode)
    session.generationId += 1
    return this.statusOf(session)
  }

  async observe(sessionId: string, input: LiveCuaObserveInput): Promise<{
    streamId: string
    state: LiveCuaSessionState
    mode: LiveCuaMode
    generationId: number
    scope: LiveCuaScope
    instruction: string | null
    frame: LiveCuaFrameSummary | null
    focusedWindow: LiveCuaWindowInfo | null
    fpsObserved: number
    image?: { mediaType: 'image/jpeg' | 'image/png'; data: string }
  }> {
    const session = this.requireOwned(sessionId, input.streamId)
    if (session.state !== 'running') {
      throw new Error(`LIVE_CUA_NOT_RUNNING: stream ${input.streamId} is ${session.state}`)
    }
    let frame = session.ring[session.ring.length - 1]
    if (input.fresh || !frame || this.isFreshFrameRequired(session)) {
      frame = await this.captureOnce(session)
    }
    const focusedWindow = input.includeFocusedWindow !== false && session.driver.focusedWindow
      ? await session.driver.focusedWindow(session.abort.signal).catch(() => null)
      : null
    const status = this.statusOf(session)
    return {
      streamId: session.streamId,
      state: session.state,
      mode: session.mode,
      generationId: session.generationId,
      scope: status.scope,
      instruction: session.instruction,
      frame: summarizeFrame(frame),
      focusedWindow,
      fpsObserved: status.fpsObserved,
      ...(input.includeImage !== false && frame ? { image: { mediaType: frame.mimeType, data: frame.dataBase64 } } : {}),
    }
  }

  async act(sessionId: string, input: LiveCuaActInput, signal?: AbortSignal): Promise<LiveCuaBurstResult> {
    const session = this.requireOwned(sessionId, input.streamId)
    if (session.state !== 'running') {
      throw new Error(`LIVE_CUA_NOT_RUNNING: stream ${input.streamId} is ${session.state}`)
    }
    if (input.expectedGenerationId !== undefined && input.expectedGenerationId !== session.generationId) {
      throw new Error(`LIVE_CUA_STALE_GENERATION: expected ${input.expectedGenerationId}, actual ${session.generationId}`)
    }
    if (this.isFreshFrameRequired(session)) {
      throw new Error('LIVE_CUA_FRESH_FRAME_REQUIRED: call live_cua_observe with fresh=true before resuming actions after a stop/preemption')
    }
    const actions = this.resolveActionsFromInput(session, input.actions, input.lines, input.coordSpace)
    if (!actions.length) {
      throw new Error('LIVE_CUA_EMPTY_ACTIONS: provide non-empty actions or lines')
    }
    if (actions.length > session.config.maxBurstActions) {
      throw new Error(`LIVE_CUA_BURST_TOO_LARGE: max ${session.config.maxBurstActions} actions per burst`)
    }
    for (const action of actions) validateAction(action)
    if (session.activeBurst) {
      throw new Error(`LIVE_CUA_BURST_IN_PROGRESS: burst ${session.activeBurst.id} is active; use live_cua_steer to preempt`)
    }

    const burstId = `burst-${randomUUID().slice(0, 8)}`
    const startedMs = performance.now()
    const beforeFrame = session.ring[session.ring.length - 1]
    const beforeSeq = beforeFrame?.seq ?? null
    const beforeHash = beforeFrame?.sha256 ?? null

    // Freefall + DeskDive safety gate BEFORE injecting any OS input
    const safety = evaluateBurstSafety(actions, session.mode, { confirmDestructive: input.confirmDestructive })
    if (!safety.ok) {
      return {
        streamId: session.streamId,
        burstId,
        generationId: session.generationId,
        mode: session.mode,
        status: safety.verdict?.needsConfirmation ? 'needs_confirmation' : 'failed',
        executedCount: 0,
        cancelledCount: actions.length,
        latencyMs: Math.round((performance.now() - startedMs) * 100) / 100,
        beforeFrameSeq: beforeSeq,
        afterFrameSeq: beforeSeq,
        screenChanged: false,
        confirmationRequired: {
          blockedIndex: safety.blockedIndex ?? 0,
          rule: safety.verdict?.rule,
          reason: safety.verdict?.reason,
        },
        steps: actions.map((action, index) => ({
          index,
          kind: action.kind,
          ok: index !== safety.blockedIndex,
          latencyMs: 0,
          dryRun: true,
          ...(index === safety.blockedIndex ? { error: `${safety.verdict?.rule ?? 'SAFETY_BLOCKED'}: ${safety.verdict?.reason ?? ''}` } : { detail: 'not executed (blocked by safety gate)' }),
        })),
        latestFrame: summarizeFrame(beforeFrame),
      }
    }

    // Dry-run / guide mode: validate & preview every action with zero OS side effects
    if (safety.dryRunOnly) {
      session.burstCount += 1
      return {
        streamId: session.streamId,
        burstId,
        generationId: session.generationId,
        mode: session.mode,
        status: 'dry-run',
        executedCount: 0,
        cancelledCount: 0,
        latencyMs: Math.round((performance.now() - startedMs) * 100) / 100,
        beforeFrameSeq: beforeSeq,
        afterFrameSeq: beforeSeq,
        screenChanged: false,
        steps: actions.map((action, index) => ({
          index,
          kind: action.kind,
          ok: true,
          latencyMs: 0,
          dryRun: true,
          detail: `dry-run preview (${session.mode}): ${JSON.stringify(action)}`,
        })),
        latestFrame: summarizeFrame(beforeFrame),
        ...(input.includeImage !== false && beforeFrame
          ? { image: { mediaType: beforeFrame.mimeType, data: beforeFrame.dataBase64 } }
          : {}),
      }
    }

    const burstAbort = new AbortController()
    const combinedSignal = signal
      ? AbortSignal.any([session.abort.signal, burstAbort.signal, signal])
      : AbortSignal.any([session.abort.signal, burstAbort.signal])

    const steps: LiveCuaActionStepResult[] = []
    let status: LiveCuaBurstResult['status'] = 'completed'
    let executedCount = 0

    const runWork = (async () => {
      if (input.atomicBatch && session.driver.supportsBatch && session.driver.executeBatch) {
        const stepStart = performance.now()
        try {
          const res = await session.driver.executeBatch(actions, session.scope, combinedSignal)
          const elapsed = Math.round((performance.now() - stepStart) * 100) / 100
          if (res.ok) {
            executedCount = actions.length
            session.executedActionCount += executedCount
            steps.push({ index: 0, kind: actions[0]!.kind, ok: true, latencyMs: elapsed, ...(res.detail ? { detail: res.detail } : {}) })
          } else {
            status = 'failed'
            steps.push({ index: 0, kind: actions[0]!.kind, ok: false, latencyMs: elapsed, error: res.error ?? 'batch failed' })
          }
        } catch (error) {
          status = combinedSignal.aborted ? 'preempted' : 'failed'
          steps.push({
            index: 0,
            kind: actions[0]!.kind,
            ok: false,
            latencyMs: Math.round((performance.now() - stepStart) * 100) / 100,
            error: error instanceof Error ? error.message : String(error),
          })
        }
        return
      }

      for (let i = 0; i < actions.length; i++) {
        if (combinedSignal.aborted) {
          status = 'preempted'
          break
        }
        const action = actions[i]!
        const stepStart = performance.now()
        try {
          const res = await session.driver.executeAction(action, session.scope, combinedSignal)
          const elapsed = Math.round((performance.now() - stepStart) * 100) / 100
          if (res.ok) {
            executedCount += 1
            session.executedActionCount += 1
            steps.push({ index: i, kind: action.kind, ok: true, latencyMs: elapsed, ...(res.detail ? { detail: res.detail } : {}) })
          } else {
            status = 'failed'
            steps.push({ index: i, kind: action.kind, ok: false, latencyMs: elapsed, error: res.error ?? 'action failed' })
            break
          }
        } catch (error) {
          const elapsed = Math.round((performance.now() - stepStart) * 100) / 100
          status = combinedSignal.aborted ? 'preempted' : 'failed'
          steps.push({
            index: i,
            kind: action.kind,
            ok: false,
            latencyMs: elapsed,
            error: error instanceof Error ? error.message : String(error),
          })
          break
        }
      }
    })()

    session.burstCount += 1
    const burstEntry = { id: burstId, abort: burstAbort, done: runWork }
    session.activeBurst = burstEntry
    try {
      await runWork
    } finally {
      if (session.activeBurst === burstEntry) session.activeBurst = null
    }

    let afterFrame = session.ring[session.ring.length - 1]
    if (input.verifyScreenChange !== false && session.state === 'running' && !session.abort.signal.aborted) {
      try {
        afterFrame = await this.captureOnce(session)
      } catch (error) {
        session.lastError = error instanceof Error ? error.message : String(error)
      }
    }

    const cancelledCount = actions.length - executedCount
    const screenChanged = beforeHash && afterFrame ? afterFrame.sha256 !== beforeHash : null
    return {
      streamId: session.streamId,
      burstId,
      generationId: session.generationId,
      mode: session.mode,
      status,
      executedCount,
      cancelledCount,
      latencyMs: Math.round((performance.now() - startedMs) * 100) / 100,
      beforeFrameSeq: beforeSeq,
      afterFrameSeq: afterFrame?.seq ?? null,
      screenChanged,
      steps,
      latestFrame: summarizeFrame(afterFrame),
      ...(input.includeImage !== false && afterFrame ? { image: { mediaType: afterFrame.mimeType, data: afterFrame.dataBase64 } } : {}),
    }
  }

  /** Freefall semantic pointing: targets an accessible UI control by label through the active safety mode. */
  async point(sessionId: string, input: LiveCuaPointInput, signal?: AbortSignal): Promise<LiveCuaBurstResult> {
    if (!input.instruction?.trim()) {
      throw new Error('LIVE_CUA_POINT_INVALID: instruction is required, e.g. Click the "Apply" button')
    }
    return this.act(sessionId, {
      streamId: input.streamId,
      actions: [{ kind: 'point', instruction: input.instruction.trim(), ...(input.role ? { role: input.role } : {}) }],
      confirmDestructive: input.confirmDestructive,
      includeImage: input.includeImage,
    }, signal)
  }

  /** Freefall zero-side-effect screen decision evaluator (predicate / choice / score) over live metadata & AT-SPI. */
  async decide(sessionId: string, input: LiveCuaDecideInput): Promise<{
    streamId: string
    frameSeq: number | null
    focusedWindow: LiveCuaWindowInfo | null
    answers: LiveCuaDecisionAnswer[]
  }> {
    const session = this.requireOwned(sessionId, input.streamId)
    if (session.state !== 'running') {
      throw new Error(`LIVE_CUA_NOT_RUNNING: stream ${input.streamId} is ${session.state}`)
    }
    if (!Array.isArray(input.questions) || !input.questions.length) {
      throw new Error('LIVE_CUA_DECIDE_EMPTY: at least one decision question is required')
    }
    let frame = session.ring[session.ring.length - 1]
    if (input.fresh || !frame) {
      frame = await this.captureOnce(session)
    }
    const focusedWindow = session.driver.focusedWindow
      ? await session.driver.focusedWindow(session.abort.signal).catch(() => null)
      : null
    const appStateText = session.driver.getAppState
      ? await session.driver.getAppState(session.scope, session.abort.signal).catch(() => '')
      : ''
    const corpus = [
      focusedWindow?.appId ?? '',
      focusedWindow?.title ?? '',
      frame?.caption ?? '',
      appStateText,
    ].join('\n')
    const corpusLower = corpus.toLowerCase()

    const answers: LiveCuaDecisionAnswer[] = input.questions.map(q => {
      if (q.kind === 'predicate') {
        const needle = (q.pattern ?? q.instructions).trim().toLowerCase()
        const matched = needle.length > 0 && corpusLower.includes(needle)
        return {
          name: q.name,
          kind: 'predicate',
          value: matched,
          evidence: matched ? `matched ${JSON.stringify(needle)} in live window/AT-SPI state` : `term ${JSON.stringify(needle)} absent from current window/AT-SPI state`,
          frameSeq: frame?.seq ?? null,
          evaluationSource: 'local-atspi-and-frame',
        }
      }
      if (q.kind === 'choice') {
        const options = q.options ?? []
        const hit = options.find(opt => corpusLower.includes(opt.toLowerCase())) ?? null
        return {
          name: q.name,
          kind: 'choice',
          value: hit,
          evidence: hit ? `option ${JSON.stringify(hit)} found in live window/AT-SPI state` : 'no option matched current window/AT-SPI state',
          frameSeq: frame?.seq ?? null,
          evaluationSource: 'local-atspi-and-frame',
        }
      }
      // score
      const levels = Math.max(2, Math.min(10, q.levels ?? 5))
      const tokens = (q.pattern ?? q.instructions).toLowerCase().split(/\s+/).filter(w => w.length >= 3)
      const hits = tokens.filter(t => corpusLower.includes(t)).length
      const ratio = tokens.length ? hits / tokens.length : 0
      const score = Math.max(1, Math.min(levels, Math.round(ratio * (levels - 1)) + 1))
      return {
        name: q.name,
        kind: 'score',
        value: score,
        evidence: `${hits}/${tokens.length} keywords matched in live window/AT-SPI state (scale 1..${levels})`,
        frameSeq: frame?.seq ?? null,
        evaluationSource: 'local-atspi-and-frame',
      }
    })

    return { streamId: session.streamId, frameSeq: frame?.seq ?? null, focusedWindow, answers }
  }

  /** Freefall task runner: registers a numbered task and runs optional actions/DSL through the safety gate. */
  async runTask(sessionId: string, input: LiveCuaRunTaskInput, signal?: AbortSignal): Promise<LiveCuaTaskRecord & { burstResult?: LiveCuaBurstResult }> {
    const session = this.requireOwned(sessionId, input.streamId)
    if (session.state !== 'running') {
      throw new Error(`LIVE_CUA_NOT_RUNNING: stream ${input.streamId} is ${session.state}`)
    }
    const taskMode = input.mode ? validateMode(input.mode) : session.mode
    if (input.mode && input.mode !== session.mode) {
      this.setMode(sessionId, input.streamId, taskMode)
    }
    const id = session.nextTaskId++
    const task: LiveCuaTaskRecord = {
      id,
      streamId: session.streamId,
      text: input.text.trim(),
      mode: taskMode,
      state: 'running',
      outcome: null,
      startedAtMs: performance.now(),
      finishedAtMs: null,
      notes: [`started in mode=${taskMode}`],
      lastBurstId: null,
    }
    session.tasks.set(id, task)
    session.instruction = task.text || session.instruction

    const hasSteps = Boolean(input.actions?.length || input.lines?.length)
    if (!hasSteps) {
      task.notes.push('no initial steps supplied; awaiting live_cua_act or live_cua_steer')
      return { ...task, notes: [...task.notes] }
    }

    try {
      const burstResult = await this.act(sessionId, {
        streamId: session.streamId,
        actions: input.actions,
        lines: input.lines,
        coordSpace: input.coordSpace,
        confirmDestructive: input.confirmDestructive,
      }, signal)
      task.lastBurstId = burstResult.burstId
      task.finishedAtMs = performance.now()
      if (burstResult.status === 'completed' || burstResult.status === 'dry-run') {
        task.state = 'done'
        task.outcome = 'completed'
        task.notes.push(`burst ${burstResult.burstId}: ${burstResult.status} (executed=${burstResult.executedCount})`)
      } else if (burstResult.status === 'needs_confirmation') {
        task.state = 'stopped'
        task.outcome = 'needs_confirmation'
        task.notes.push(`blocked by safety gate: ${burstResult.confirmationRequired?.rule ?? 'UNKNOWN'}`)
      } else if (burstResult.status === 'preempted') {
        task.state = 'stopped'
        task.outcome = 'stopped'
        task.notes.push(`preempted (executed=${burstResult.executedCount}, cancelled=${burstResult.cancelledCount})`)
      } else {
        task.state = 'failed'
        task.outcome = 'failed'
        task.notes.push('burst failed')
      }
      return { ...task, notes: [...task.notes], burstResult }
    } catch (error) {
      task.state = 'failed'
      task.outcome = 'failed'
      task.finishedAtMs = performance.now()
      task.notes.push(error instanceof Error ? error.message : String(error))
      return { ...task, notes: [...task.notes] }
    }
  }

  taskStatus(sessionId: string, streamId: string, taskId: number): LiveCuaTaskRecord {
    const session = this.requireOwned(sessionId, streamId)
    const task = session.tasks.get(taskId)
    if (!task) throw new Error(`LIVE_CUA_TASK_NOT_FOUND: ${taskId}`)
    return { ...task, notes: [...task.notes] }
  }

  listTasks(sessionId: string, streamId: string): LiveCuaTaskRecord[] {
    const session = this.requireOwned(sessionId, streamId)
    return [...session.tasks.values()].map(t => ({ ...t, notes: [...t.notes] }))
  }

  /** Mid-flight interrupt & redirect: preempts active burst and optionally runs steering actions immediately. */
  async steer(sessionId: string, input: LiveCuaSteerInput, signal?: AbortSignal): Promise<{
    streamId: string
    generationId: number
    preemptedBurstId: string | null
    steerLatencyMs: number
    steerCount: number
    status: LiveCuaSessionStatus
    burstResult?: LiveCuaBurstResult
    image?: { mediaType: 'image/jpeg' | 'image/png'; data: string }
  }> {
    const session = this.requireOwned(sessionId, input.streamId)
    if (session.state !== 'running') {
      throw new Error(`LIVE_CUA_NOT_RUNNING: cannot steer stream in state ${session.state}`)
    }
    const steerStart = performance.now()
    let preemptedBurstId: string | null = null
    if (session.activeBurst) {
      preemptedBurstId = session.activeBurst.id
      session.activeBurst.abort.abort(new Error('LIVE_CUA_STEER_PREEMPTED'))
      await session.activeBurst.done.catch(() => undefined)
    }
    if (input.scope) session.scope = validateScope(input.scope)
    if (input.instruction !== undefined) session.instruction = input.instruction.trim() || null
    session.generationId += 1
    session.steerCount += 1
    const steerLatencyMs = Math.round((performance.now() - steerStart) * 100) / 100
    session.lastSteerLatencyMs = steerLatencyMs

    const hasNext = Boolean(input.actions?.length || input.lines?.length)
    let burstResult: LiveCuaBurstResult | undefined
    if (hasNext) {
      // Clear fresh-frame requirement if caller explicitly steers with fresh replacement steps
      session.freshFrameRequiredAfterSeq = null
      burstResult = await this.act(sessionId, {
        streamId: session.streamId,
        actions: input.actions,
        lines: input.lines,
        coordSpace: input.coordSpace,
        confirmDestructive: input.confirmDestructive,
        includeImage: input.includeImage,
      }, signal)
    } else if (preemptedBurstId) {
      // Preempting without replacement steps requires a fresh frame before resuming (Freefall rule)
      session.freshFrameRequiredAfterSeq = session.ring[session.ring.length - 1]?.seq ?? 0
    }

    const latest = session.ring[session.ring.length - 1]
    return {
      streamId: session.streamId,
      generationId: session.generationId,
      preemptedBurstId,
      steerLatencyMs,
      steerCount: session.steerCount,
      status: this.statusOf(session),
      ...(burstResult ? { burstResult } : {}),
      ...(!burstResult && input.includeImage !== false && latest
        ? { image: { mediaType: latest.mimeType, data: latest.dataBase64 } }
        : {}),
    }
  }

  /** Pause/preempt active burst & tasks WITHOUT closing the live stream (Freefall `freefall_stop` semantics). */
  async stopActive(sessionId: string, streamId: string, reason = 'USER_STOP'): Promise<LiveCuaSessionStatus> {
    const session = this.requireOwned(sessionId, streamId)
    if (session.state !== 'running') return this.statusOf(session)
    if (session.activeBurst) {
      session.activeBurst.abort.abort(new Error(reason))
      await session.activeBurst.done.catch(() => undefined)
    }
    for (const task of session.tasks.values()) {
      if (task.state === 'running' || task.state === 'queued') {
        task.state = 'stopped'
        task.outcome = 'stopped'
        task.finishedAtMs = performance.now()
        task.notes.push(`stopped: ${reason}`)
      }
    }
    session.generationId += 1
    session.freshFrameRequiredAfterSeq = session.ring[session.ring.length - 1]?.seq ?? 0
    return this.statusOf(session)
  }

  status(sessionId: string, streamId: string): LiveCuaSessionStatus {
    return this.statusOf(this.requireOwned(sessionId, streamId))
  }

  list(sessionId: string): LiveCuaSessionStatus[] {
    return [...this.sessions.values()]
      .filter(s => s.sessionId === sessionId)
      .map(s => this.statusOf(s))
  }

  async stop(sessionId: string, streamId: string, reason = 'USER_STOP'): Promise<LiveCuaSessionStatus> {
    const session = this.requireOwned(sessionId, streamId)
    if (session.state === 'running') {
      session.state = 'stopped'
      session.stopReason = reason
      session.generationId += 1
      for (const task of session.tasks.values()) {
        if (task.state === 'running' || task.state === 'queued') {
          task.state = 'stopped'
          task.outcome = 'stopped'
          task.finishedAtMs = performance.now()
          task.notes.push(`stopped: ${reason}`)
        }
      }
      session.activeBurst?.abort.abort(new Error(reason))
      session.abort.abort(new Error(reason))
      await Promise.allSettled([session.activeBurst?.done, session.loopDone])
    }
    return this.statusOf(session)
  }

  async disposeAll(): Promise<void> {
    const all = [...this.sessions.values()]
    for (const session of all) {
      if (session.state === 'running') {
        session.state = 'stopped'
        session.stopReason = 'PLUGIN_DISPOSED'
        session.activeBurst?.abort.abort(new Error('PLUGIN_DISPOSED'))
        session.abort.abort(new Error('PLUGIN_DISPOSED'))
      }
    }
    await Promise.allSettled(all.flatMap(s => [s.activeBurst?.done, s.loopDone]))
    this.sessions.clear()
    this.activeByOwner.clear()
  }
}
