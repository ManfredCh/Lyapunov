/**
 * Warm stdio JSON-RPC MCP driver talking directly to pinned `computer-use-linux` (v0.7.72+).
 * Keeps one persistent child process per live CUA session so frame captures, AT-SPI pointing,
 * `get_app_state`, and `run_batch` bursts run with zero per-call spawn overhead.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type {
  LiveCuaAction,
  LiveCuaCaptureRequest,
  LiveCuaCapturedImage,
  LiveCuaDriver,
  LiveCuaScope,
  LiveCuaWindowInfo,
} from './types.ts'

interface JsonRpcResponse {
  id?: number
  result?: {
    isError?: boolean
    content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>
    tools?: Array<{ name: string }>
  }
  error?: { code?: number; message?: string }
}

interface PendingCall {
  resolve: (value: JsonRpcResponse) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface LinuxDriverOptions {
  /** Explicit computer-use-linux binary path; falls back to env / pinned product runtime. */
  binaryPath?: string
  /** Environment variables forwarded to the child (DISPLAY / WAYLAND_DISPLAY / DBUS / XDG). */
  env?: NodeJS.ProcessEnv
  /** Per-RPC timeout in milliseconds (default 15000). */
  rpcTimeoutMs?: number
}

/** Locate an executable `computer-use-linux` binary from explicit config, env, or product `.runtime`. */
export function resolveComputerUseLinuxBinary(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
  searchRoots: readonly string[] = [process.cwd(), resolve(import.meta.dirname, '../../..')],
): string | undefined {
  const candidates: string[] = []
  if (explicit?.trim()) candidates.push(explicit.trim())
  if (env.COMPUTER_USE_LINUX_BIN?.trim()) candidates.push(env.COMPUTER_USE_LINUX_BIN.trim())
  const variant = env.LYAPUNOV_COMPUTER_USE_LINUX_VARIANT === 'local' ? 'bin' : 'official'
  for (const root of searchRoots) {
    candidates.push(join(root, '.runtime/computer-use-linux', variant, 'computer-use-linux'))
    candidates.push(join(root, '.runtime/computer-use-linux/official/computer-use-linux'))
  }
  if (env.HOME) {
    candidates.push(join(env.HOME, '.local/bin/computer-use-linux'))
  }
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      accessSync(file, constants.X_OK)
      return file
    } catch {
      // Not executable; try next candidate.
    }
  }
  return undefined
}

/** Run non-destructive host diagnostics for CLI `lyapunov-live-cua-mcp doctor`. */
export function runLinuxDriverDoctor(options: LinuxDriverOptions = {}) {
  const env = options.env ?? process.env
  const binary = resolveComputerUseLinuxBinary(options.binaryPath, env)
  const hasDisplay = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)
  let backendDoctor: unknown = null
  let doctorOk = false
  if (binary && hasDisplay) {
    const res = spawnSync(binary, ['doctor'], { encoding: 'utf8', env, timeout: 10000 })
    if (res.status === 0 && res.stdout.trim()) {
      try {
        backendDoctor = JSON.parse(res.stdout)
        doctorOk = true
      } catch {
        backendDoctor = res.stdout.trim().slice(0, 800)
      }
    } else {
      backendDoctor = (res.stderr || res.stdout || `exit ${res.status}`).trim().slice(0, 800)
    }
  }
  return {
    platform: process.platform,
    arch: process.arch,
    display: env.DISPLAY ?? null,
    waylandDisplay: env.WAYLAND_DISPLAY ?? null,
    binaryPath: binary ?? null,
    ready: Boolean(binary && hasDisplay && doctorOk),
    backendDoctor,
    remedy: !binary
      ? 'Install pinned computer-use-linux v0.7.72 via `bun --no-env-file script/computer-use-linux.ts` or set COMPUTER_USE_LINUX_BIN.'
      : !hasDisplay
        ? 'Run inside a graphical X11 or Wayland desktop session (DISPLAY or WAYLAND_DISPLAY).'
        : null,
  }
}

function scopeFieldsForTool(tool: string, scope: LiveCuaScope): Record<string, unknown> {
  const fields: Record<string, unknown> = {}
  if (scope.windowId !== undefined) fields.window_id = scope.windowId
  else if (scope.appId) fields.app_id = scope.appId
  else if (scope.title) {
    if (tool === 'click' || tool === 'scroll' || tool === 'drag') fields.window_title = scope.title
    else fields.title = scope.title
  }
  return fields
}

/** Extract a concise target label from a natural Freefall `point` instruction like `Click the "Apply" button`. */
function extractPointLabel(instruction: string): string {
  const quoted = /["'“”‘’]([^"'“”‘’]+)["'“”‘’]/.exec(instruction)
  if (quoted?.[1]?.trim()) return quoted[1].trim()
  return instruction.replace(/^(?:click|tap|press|select|open)\s+(?:the\s+)?/i, '').replace(/\s+(?:button|link|menu|tab|field|input)$/i, '').trim() || instruction.trim()
}

function actionToMcpStep(action: LiveCuaAction, scope: LiveCuaScope): { tool?: string; args?: Record<string, unknown>; sleep_ms?: number } {
  switch (action.kind) {
    case 'sleep':
      return { sleep_ms: Math.max(0, Math.min(30000, Math.round(action.ms))) }
    case 'activate_window':
      return {
        tool: 'activate_window',
        args: { ...scopeFieldsForTool('activate_window', scope), screenshot_after: false },
      }
    case 'point':
      return {
        tool: 'click',
        args: {
          ...scopeFieldsForTool('click', scope),
          name: extractPointLabel(action.instruction),
          ...(action.role ? { role: action.role } : {}),
          ...(action.delivery ? { delivery: action.delivery } : {}),
          screenshot_after: false,
        },
      }
    case 'click':
      return {
        tool: 'click',
        args: {
          ...scopeFieldsForTool('click', scope),
          x: Math.round(action.x),
          y: Math.round(action.y),
          ...(action.button ? { button: action.button } : {}),
          ...(action.clickCount !== undefined ? { click_count: action.clickCount } : {}),
          ...(action.relative !== undefined ? { relative: action.relative } : {}),
          ...(action.delivery ? { delivery: action.delivery } : {}),
          screenshot_after: false,
        },
      }
    case 'type_text':
      return {
        tool: 'type_text',
        args: {
          ...scopeFieldsForTool('type_text', scope),
          text: action.text,
          ...(action.delivery ? { delivery: action.delivery } : {}),
          screenshot_after: false,
        },
      }
    case 'press_key':
      return {
        tool: 'press_key',
        args: {
          ...scopeFieldsForTool('press_key', scope),
          key: action.key,
          ...(action.delivery ? { delivery: action.delivery } : {}),
          screenshot_after: false,
        },
      }
    case 'scroll':
      return {
        tool: 'scroll',
        args: {
          ...scopeFieldsForTool('scroll', scope),
          direction: action.direction,
          ...(action.x !== undefined ? { x: Math.round(action.x) } : {}),
          ...(action.y !== undefined ? { y: Math.round(action.y) } : {}),
          ...(action.pages !== undefined ? { pages: action.pages } : {}),
          ...(action.relative !== undefined ? { relative: action.relative } : {}),
          ...(action.delivery ? { delivery: action.delivery } : {}),
          screenshot_after: false,
        },
      }
    case 'drag':
      return {
        tool: 'drag',
        args: {
          ...scopeFieldsForTool('drag', scope),
          start_x: Math.round(action.startX),
          start_y: Math.round(action.startY),
          end_x: Math.round(action.endX),
          end_y: Math.round(action.endY),
          ...(action.delivery ? { delivery: action.delivery } : {}),
          screenshot_after: false,
        },
      }
  }
}

function parseDimensionsFromCaption(caption: string): { width?: number; height?: number } {
  // computer-use-linux captions report coordinate_width/coordinate_height or WxH
  const cw = /coordinate_width["']?\s*[:=]\s*(\d+)/i.exec(caption)
  const ch = /coordinate_height["']?\s*[:=]\s*(\d+)/i.exec(caption)
  if (cw && ch) return { width: Number(cw[1]), height: Number(ch[1]) }
  const pair = /\b(\d{3,4})\s*[x×]\s*(\d{3,4})\b/.exec(caption)
  if (pair) return { width: Number(pair[1]), height: Number(pair[2]) }
  return {}
}

export class ComputerUseLinuxMcpDriver implements LiveCuaDriver {
  readonly name = 'computer-use-linux-mcp'
  readonly platform = 'linux'
  supportsBatch = false

  private readonly binaryPath: string
  private readonly env: NodeJS.ProcessEnv
  private readonly rpcTimeoutMs: number
  private child: ChildProcessWithoutNullStreams | null = null
  private readyPromise: Promise<void> | null = null
  private nextId = 1
  private stdoutBuffer = ''
  private readonly pending = new Map<number, PendingCall>()
  private disposed = false

  constructor(options: LinuxDriverOptions = {}) {
    const env = options.env ?? process.env
    if (process.platform !== 'linux') {
      throw new Error(`LIVE_CUA_PLATFORM_UNSUPPORTED: linux MCP driver cannot run on ${process.platform}`)
    }
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
      throw new Error('LIVE_CUA_NO_DISPLAY: DISPLAY or WAYLAND_DISPLAY is required for Linux desktop streaming')
    }
    const resolved = resolveComputerUseLinuxBinary(options.binaryPath, env)
    if (!resolved) {
      throw new Error('LIVE_CUA_BINARY_MISSING: computer-use-linux binary not found; run `bun --no-env-file script/computer-use-linux.ts` or set COMPUTER_USE_LINUX_BIN')
    }
    this.binaryPath = resolved
    this.env = env
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 15000
  }

  private async ensureReady(): Promise<void> {
    if (this.disposed) throw new Error('LIVE_CUA_DRIVER_DISPOSED')
    if (this.readyPromise) return this.readyPromise
    this.readyPromise = this.boot()
    try {
      await this.readyPromise
    } catch (error) {
      this.readyPromise = null
      throw error
    }
  }

  private async boot(): Promise<void> {
    const child = spawn(this.binaryPath, ['mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...this.env,
        COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP: this.env.COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP ?? '1',
      },
    })
    this.child = child
    child.stdout.on('data', chunk => {
      this.stdoutBuffer += chunk.toString('utf8')
      const lines = this.stdoutBuffer.split('\n')
      this.stdoutBuffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        let parsed: JsonRpcResponse
        try {
          parsed = JSON.parse(trimmed) as JsonRpcResponse
        } catch {
          continue
        }
        if (typeof parsed.id === 'number') {
          const waiter = this.pending.get(parsed.id)
          if (waiter) {
            this.pending.delete(parsed.id)
            clearTimeout(waiter.timer)
            waiter.resolve(parsed)
          }
        }
      }
    })
    const failAll = (reason: string) => {
      for (const [id, waiter] of this.pending) {
        this.pending.delete(id)
        clearTimeout(waiter.timer)
        waiter.reject(new Error(reason))
      }
      if (this.child === child) {
        this.child = null
        this.readyPromise = null
      }
    }
    child.on('error', err => failAll(`LIVE_CUA_MCP_PROCESS_ERROR: ${err.message}`))
    child.on('exit', (code, sig) => failAll(`LIVE_CUA_MCP_EXITED: code=${code ?? 'null'} signal=${sig ?? 'null'}`))

    await this.rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'lyapunov-live-cua', version: '0.3.0' },
    })
    this.notify('notifications/initialized', {})
    const toolsResp = await this.rpc('tools/list', {})
    const toolNames = new Set((toolsResp.result?.tools ?? []).map(t => t.name))
    this.supportsBatch = toolNames.has('run_batch')
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child || this.child.killed) return
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }

  private rpc(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<JsonRpcResponse> {
    if (signal?.aborted) return Promise.reject(new Error('LIVE_CUA_ABORTED'))
    if (!this.child || this.child.killed) return Promise.reject(new Error('LIVE_CUA_MCP_NOT_RUNNING'))
    const id = this.nextId++
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id)
        if (entry) {
          this.pending.delete(id)
          clearTimeout(entry.timer)
          reject(new Error('LIVE_CUA_ABORTED'))
        }
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
        reject(new Error(`LIVE_CUA_RPC_TIMEOUT: ${method}`))
      }, this.rpcTimeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: resp => { signal?.removeEventListener('abort', onAbort); resolve(resp) },
        reject: err => { signal?.removeEventListener('abort', onAbort); reject(err) },
        timer,
      })
      this.child!.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  private async callTool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    await this.ensureReady()
    const resp = await this.rpc('tools/call', { name, arguments: args }, signal)
    if (resp.error) {
      throw new Error(`LIVE_CUA_TOOL_ERROR(${name}): ${resp.error.message ?? 'unknown'}`)
    }
    return resp.result ?? { content: [] }
  }

  async captureFrame(request: LiveCuaCaptureRequest, signal: AbortSignal): Promise<LiveCuaCapturedImage> {
    const args: Record<string, unknown> = {
      format: request.format,
      max_width: request.maxWidth,
      max_height: request.maxHeight,
      ...(request.format === 'jpeg' ? { quality: request.quality } : {}),
    }
    if (request.scope.windowId !== undefined) {
      args.window_id = request.scope.windowId
      args.raise_window = request.raiseWindow
    } else if (request.scope.appId) {
      args.app_id = request.scope.appId
      args.raise_window = request.raiseWindow
    } else if (request.scope.title) {
      args.title = request.scope.title
      args.raise_window = request.raiseWindow
    } else if (request.scope.monitor !== undefined) {
      args.monitor = request.scope.monitor
    } else {
      args.full_screen = true
    }

    const res = await this.callTool('screenshot', args, signal)
    const content = res.content ?? []
    const text = content.filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text!).join('\n')
    if (res.isError) throw new Error(`LIVE_CUA_SCREENSHOT_FAILED: ${text || 'unknown error'}`)
    const image = content.find(c => c.type === 'image' && typeof c.data === 'string')
    if (!image?.data) throw new Error(`LIVE_CUA_SCREENSHOT_EMPTY: ${text || 'no image returned'}`)
    const mimeType = image.mimeType === 'image/png' ? 'image/png' : 'image/jpeg'
    const dims = parseDimensionsFromCaption(text)
    return { mimeType, dataBase64: image.data, ...dims, ...(text ? { caption: text } : {}) }
  }

  async executeAction(action: LiveCuaAction, scope: LiveCuaScope, signal: AbortSignal): Promise<{ ok: boolean; detail?: string; error?: string }> {
    if (action.kind === 'sleep') {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(new Error('LIVE_CUA_ABORTED'))
        const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, Math.max(0, action.ms))
        const onAbort = () => { clearTimeout(timer); reject(new Error('LIVE_CUA_ABORTED')) }
        signal.addEventListener('abort', onAbort, { once: true })
      })
      return { ok: true, detail: `slept ${action.ms}ms` }
    }
    const step = actionToMcpStep(action, scope)
    if (!step.tool) return { ok: true }
    const res = await this.callTool(step.tool, step.args ?? {}, signal)
    const text = (res.content ?? []).filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text!).join('\n')
    if (res.isError) return { ok: false, error: text || `${step.tool} failed` }
    return { ok: true, ...(text ? { detail: text.slice(0, 400) } : {}) }
  }

  async executeBatch(actions: readonly LiveCuaAction[], scope: LiveCuaScope, signal: AbortSignal): Promise<{ ok: boolean; detail?: string; error?: string }> {
    await this.ensureReady()
    if (!this.supportsBatch) {
      throw new Error('LIVE_CUA_BATCH_UNSUPPORTED')
    }
    const steps = actions.map(action => actionToMcpStep(action, scope))
    const res = await this.callTool('run_batch', { steps, stop_on_error: true, auto_snapshot_id: true }, signal)
    const text = (res.content ?? []).filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text!).join('\n')
    if (res.isError) return { ok: false, error: text || 'run_batch failed' }
    return { ok: true, ...(text ? { detail: text.slice(0, 600) } : {}) }
  }

  async getAppState(scope: LiveCuaScope, signal: AbortSignal): Promise<string> {
    const args: Record<string, unknown> = {
      ...scopeFieldsForTool('get_app_state', scope),
      detail: 'minimal',
      max_nodes: 250,
    }
    const res = await this.callTool('get_app_state', args, signal)
    return (res.content ?? []).filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text!).join('\n')
  }

  async listWindows(signal: AbortSignal): Promise<LiveCuaWindowInfo[]> {
    const res = await this.callTool('list_windows', {}, signal)
    const text = (res.content ?? []).filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text!).join('\n')
    if (res.isError || !text) return []
    try {
      const parsed = JSON.parse(text) as { windows?: Array<Record<string, unknown>> }
      return (parsed.windows ?? []).map(w => ({
        ...(typeof w.window_id === 'number' ? { windowId: w.window_id } : {}),
        ...(typeof w.app_id === 'string' ? { appId: w.app_id } : {}),
        ...(typeof w.title === 'string' ? { title: w.title } : {}),
        ...(typeof w.pid === 'number' ? { pid: w.pid } : {}),
        ...(typeof w.focused === 'boolean' ? { focused: w.focused } : {}),
      }))
    } catch {
      return []
    }
  }

  async focusedWindow(signal: AbortSignal): Promise<LiveCuaWindowInfo | null> {
    const res = await this.callTool('focused_window', {}, signal)
    const text = (res.content ?? []).filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text!).join('\n')
    if (res.isError || !text) return null
    try {
      const w = JSON.parse(text) as Record<string, unknown>
      return {
        ...(typeof w.window_id === 'number' ? { windowId: w.window_id } : {}),
        ...(typeof w.app_id === 'string' ? { appId: w.app_id } : {}),
        ...(typeof w.title === 'string' ? { title: w.title } : {}),
        ...(typeof w.pid === 'number' ? { pid: w.pid } : {}),
        focused: true,
      }
    } catch {
      return null
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const child = this.child
    this.child = null
    this.readyPromise = null
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id)
      clearTimeout(waiter.timer)
      waiter.reject(new Error('LIVE_CUA_DRIVER_DISPOSED'))
    }
    if (!child || child.exitCode !== null) return
    await new Promise<void>(resolve => {
      const force = setTimeout(() => { try { child.kill('SIGKILL') } catch {}; resolve() }, 1500)
      child.once('exit', () => { clearTimeout(force); resolve() })
      try { child.kill('SIGTERM') } catch { clearTimeout(force); resolve() }
    })
  }
}
