/**
 * Contracts for Lyapunov's Skydive / Freefall / DeskDive-style real-time Computer Use MCP & plugin.
 * Pure serializable types; platform drivers implement LiveCuaDriver.
 */
import type { LiveCuaMode } from './safety.ts'
import type { CoordSpace } from './dsl.ts'

export type { LiveCuaMode } from './safety.ts'
export type { CoordSpace } from './dsl.ts'

export interface LiveCuaScope {
  /** Explicit window id from list_windows (highest priority). */
  windowId?: number
  /** Application id (e.g. "firefox", "code"). */
  appId?: string
  /** Window title substring match. */
  title?: string
  /** 0-based monitor index in reading order (mutually exclusive with window targets). */
  monitor?: number
  /** Explicit opt-in required to capture/operate the full desktop without a narrower target. */
  fullScreen?: boolean
}

export interface LiveCuaStreamConfig {
  /** Continuous background frame capture rate in Hz (0.5..5). Default 2. */
  fps?: number
  /** Frame image format; jpeg keeps streaming frames fast and compact. Default 'jpeg'. */
  format?: 'jpeg' | 'png'
  /** JPEG quality 1..95 (default 72). */
  quality?: number
  /** Maximum frame width in pixels (320..1920, default 1280). */
  maxWidth?: number
  /** Maximum frame height in pixels (240..1920, default 720). */
  maxHeight?: number
  /** Safety wall-clock horizon in seconds (5..600, default 120). */
  maxDurationS?: number
  /** Maximum actions allowed per single burst (1..30, default 12). */
  maxBurstActions?: number
  /** Number of recent frames retained in the in-memory ring buffer (2..16, default 8). */
  ringSize?: number
  /** Whether window screenshots raise the window (default false to minimize focus disruption). */
  raiseWindow?: boolean
}

export interface LiveCuaFrame {
  seq: number
  capturedAtMs: number
  captureLatencyMs: number
  mimeType: 'image/jpeg' | 'image/png'
  dataBase64: string
  bytes: number
  sha256: string
  /** True when sha256 differs from the immediately preceding frame in this stream. */
  changed: boolean
  width?: number
  height?: number
  caption?: string
}

export interface LiveCuaFrameSummary {
  seq: number
  capturedAtMs: number
  ageMs: number
  captureLatencyMs: number
  mimeType: 'image/jpeg' | 'image/png'
  bytes: number
  sha256: string
  changed: boolean
  width?: number
  height?: number
  caption?: string
}

export type LiveCuaDelivery = 'focus' | 'background'

export interface LiveCuaClickAction {
  kind: 'click'
  x: number
  y: number
  button?: 'left' | 'right' | 'middle'
  clickCount?: number
  relative?: boolean
  delivery?: LiveCuaDelivery
}

export interface LiveCuaPointAction {
  kind: 'point'
  /** Semantic target description or accessible label, e.g. 'Click the "Apply" button' or 'Apply'. */
  instruction: string
  role?: string
  delivery?: LiveCuaDelivery
}

export interface LiveCuaTypeTextAction {
  kind: 'type_text'
  text: string
  delivery?: LiveCuaDelivery
}

export interface LiveCuaPressKeyAction {
  kind: 'press_key'
  key: string
  delivery?: LiveCuaDelivery
}

export interface LiveCuaScrollAction {
  kind: 'scroll'
  direction: 'up' | 'down' | 'left' | 'right'
  x?: number
  y?: number
  pages?: number
  relative?: boolean
  delivery?: LiveCuaDelivery
}

export interface LiveCuaDragAction {
  kind: 'drag'
  startX: number
  startY: number
  endX: number
  endY: number
  delivery?: LiveCuaDelivery
}

export interface LiveCuaActivateWindowAction {
  kind: 'activate_window'
}

export interface LiveCuaSleepAction {
  kind: 'sleep'
  ms: number
}

export type LiveCuaAction =
  | LiveCuaClickAction
  | LiveCuaPointAction
  | LiveCuaTypeTextAction
  | LiveCuaPressKeyAction
  | LiveCuaScrollAction
  | LiveCuaDragAction
  | LiveCuaActivateWindowAction
  | LiveCuaSleepAction

export interface LiveCuaActionStepResult {
  index: number
  kind: LiveCuaAction['kind']
  ok: boolean
  latencyMs: number
  dryRun?: boolean
  detail?: string
  error?: string
}

export interface LiveCuaBurstResult {
  streamId: string
  burstId: string
  generationId: number
  mode: LiveCuaMode
  status: 'completed' | 'dry-run' | 'needs_confirmation' | 'preempted' | 'failed'
  executedCount: number
  cancelledCount: number
  latencyMs: number
  beforeFrameSeq: number | null
  afterFrameSeq: number | null
  screenChanged: boolean | null
  confirmationRequired?: { blockedIndex: number; rule?: string; reason?: string }
  steps: LiveCuaActionStepResult[]
  latestFrame: LiveCuaFrameSummary | null
  /** Present only when includeImage is requested; stripped before JSON text rendering. */
  image?: { mediaType: 'image/jpeg' | 'image/png'; data: string }
}

export interface LiveCuaDecisionQuestion {
  name: string
  kind: 'predicate' | 'choice' | 'score'
  instructions: string
  /** Substring or regex pattern checked against live window title / AT-SPI tree when using local heuristic evaluation. */
  pattern?: string
  options?: string[]
  levels?: number
}

export interface LiveCuaDecisionAnswer {
  name: string
  kind: 'predicate' | 'choice' | 'score'
  value: boolean | string | number | null
  evidence: string
  frameSeq: number | null
  evaluationSource: 'local-atspi-and-frame'
}

export type LiveCuaTaskOutcome = 'completed' | 'stopped' | 'needs_input' | 'needs_confirmation' | 'failed' | null

export interface LiveCuaTaskRecord {
  id: number
  streamId: string
  text: string
  mode: LiveCuaMode
  state: 'queued' | 'running' | 'done' | 'stopped' | 'failed'
  outcome: LiveCuaTaskOutcome
  startedAtMs: number
  finishedAtMs: number | null
  notes: string[]
  lastBurstId: string | null
}

export type LiveCuaSessionState = 'running' | 'stopped' | 'expired' | 'faulted'

export interface LiveCuaWindowInfo {
  windowId?: number
  appId?: string
  title?: string
  pid?: number
  focused?: boolean
}

export interface LiveCuaSessionStatus {
  streamId: string
  sessionId: string
  driverName: string
  platform: string
  mode: LiveCuaMode
  generationId: number
  freshFrameRequired: boolean
  state: LiveCuaSessionState
  scope: LiveCuaScope
  instruction: string | null
  fpsTarget: number
  fpsObserved: number
  frameCount: number
  changedFrameCount: number
  ringBufferedFrames: number
  latestFrame: LiveCuaFrameSummary | null
  activeBurstId: string | null
  burstCount: number
  executedActionCount: number
  steerCount: number
  lastSteerLatencyMs: number | null
  taskCount: number
  elapsedMs: number
  remainingBudgetS: number
  stopReason: string | null
  lastError: string | null
}

export interface LiveCuaCaptureRequest {
  scope: LiveCuaScope
  format: 'jpeg' | 'png'
  quality: number
  maxWidth: number
  maxHeight: number
  raiseWindow: boolean
}

export interface LiveCuaCapturedImage {
  mimeType: 'image/jpeg' | 'image/png'
  dataBase64: string
  width?: number
  height?: number
  caption?: string
}

/** Platform-agnostic backend driver (Linux computer-use-linux MCP, DeskDive, macOS/Windows native CUA, or test double). */
export interface LiveCuaDriver {
  readonly name: string
  readonly platform: string
  readonly supportsBatch: boolean
  captureFrame(request: LiveCuaCaptureRequest, signal: AbortSignal): Promise<LiveCuaCapturedImage>
  executeAction(action: LiveCuaAction, scope: LiveCuaScope, signal: AbortSignal): Promise<{ ok: boolean; detail?: string; error?: string }>
  executeBatch?(actions: readonly LiveCuaAction[], scope: LiveCuaScope, signal: AbortSignal): Promise<{ ok: boolean; detail?: string; error?: string }>
  listWindows?(signal: AbortSignal): Promise<LiveCuaWindowInfo[]>
  focusedWindow?(signal: AbortSignal): Promise<LiveCuaWindowInfo | null>
  getAppState?(scope: LiveCuaScope, signal: AbortSignal): Promise<string>
  dispose(): Promise<void>
}
