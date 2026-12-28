/**
 * Standalone line-delimited JSON-RPC 2.0 stdio MCP server for @lyapunov/live-cua.
 *
 * Implements DeskDive-style out-of-band preemption: while a slow `live_cua_act` or `live_cua_observe`
 * is running on the pipe, an incoming `live_cua_stop` or `live_cua_steer` executes IMMEDIATELY
 * without waiting in the sequential queue, aborting the active burst in milliseconds.
 *
 * Stdout is strictly reserved for JSON-RPC frames; never log to stdout.
 */
import type { Readable, Writable } from 'node:stream'
import { LiveCuaRegistry, type LiveCuaDriverFactory } from './session.ts'
import type { LiveCuaMode } from './types.ts'

export const MCP_SERVER_NAME = 'lyapunov-live-cua-mcp'
export const MCP_SERVER_VERSION = '0.3.0'

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'])
const PREEMPTIVE_TOOLS = new Set(['live_cua_stop', 'live_cua_steer'])

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

const SCOPE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    windowId: { type: 'integer', minimum: 0 },
    appId: { type: 'string' },
    title: { type: 'string' },
    monitor: { type: 'integer', minimum: 0 },
    fullScreen: { type: 'boolean' },
  },
}

const ACTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind'],
  properties: {
    kind: { type: 'string', enum: ['click', 'point', 'type_text', 'press_key', 'scroll', 'drag', 'activate_window', 'sleep'] },
    x: { type: 'number' },
    y: { type: 'number' },
    button: { type: 'string', enum: ['left', 'right', 'middle'] },
    clickCount: { type: 'integer', minimum: 1, maximum: 10 },
    relative: { type: 'boolean' },
    delivery: { type: 'string', enum: ['focus', 'background'] },
    instruction: { type: 'string' },
    role: { type: 'string' },
    text: { type: 'string' },
    key: { type: 'string' },
    direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
    pages: { type: 'number' },
    startX: { type: 'number' },
    startY: { type: 'number' },
    endX: { type: 'number' },
    endY: { type: 'number' },
    ms: { type: 'number', minimum: 0, maximum: 10000 },
  },
}

const MODE_ENUM = ['dry-run', 'guide', 'background', 'drive']

export function mcpToolDefinitions() {
  return [
    {
      name: 'live_cua_windows',
      description: 'List visible desktop windows (windowId, appId, title, pid, focused) to choose an explicit scope before starting a stream.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { streamId: { type: 'string' } },
      },
    },
    {
      name: 'live_cua_start',
      description: 'Start a Freefall/DeskDive-style continuous screen stream with a warm driver process, JPEG ring buffer, SHA-256 change detection, and safety gate. Defaults to mode="dry-run" (no OS input until mode="background" or "drive" is chosen).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['scope'],
        properties: {
          scope: SCOPE_SCHEMA,
          mode: { type: 'string', enum: MODE_ENUM, default: 'dry-run' },
          instruction: { type: 'string' },
          streamId: { type: 'string' },
          includeImage: { type: 'boolean', default: true },
          config: {
            type: 'object',
            additionalProperties: false,
            properties: {
              fps: { type: 'number', minimum: 0.5, maximum: 5 },
              format: { type: 'string', enum: ['jpeg', 'png'] },
              quality: { type: 'integer', minimum: 1, maximum: 95 },
              maxWidth: { type: 'integer', minimum: 320, maximum: 1920 },
              maxHeight: { type: 'integer', minimum: 240, maximum: 1920 },
              maxDurationS: { type: 'number', minimum: 5, maximum: 600 },
              maxBurstActions: { type: 'integer', minimum: 1, maximum: 30 },
              ringSize: { type: 'integer', minimum: 2, maximum: 16 },
              raiseWindow: { type: 'boolean' },
            },
          },
        },
      },
    },
    {
      name: 'live_cua_observe',
      description: 'Return the latest JPEG/PNG frame from the warm ring buffer (or force a fresh capture with fresh=true), along with frame sequence, age, SHA-256 change flag, mode, generationId, and focused window.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['streamId'],
        properties: {
          streamId: { type: 'string' },
          fresh: { type: 'boolean' },
          includeImage: { type: 'boolean', default: true },
          includeFocusedWindow: { type: 'boolean', default: true },
        },
      },
    },
    {
      name: 'live_cua_act',
      description: 'Execute validated structured actions or Freefall DSL command lines (e.g. `click 500 320`, `type "hi"`, `key Return`, `point "Apply"`) through the safety gate in the active mode. Supports pixel, unit [0..1], or norm1000 [0..1000] coordinates and native run_batch.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['streamId'],
        properties: {
          streamId: { type: 'string' },
          actions: { type: 'array', items: ACTION_SCHEMA },
          lines: { type: 'array', items: { type: 'string' } },
          coordSpace: { type: 'string', enum: ['pixel', 'unit', 'norm1000'], default: 'pixel' },
          expectedGenerationId: { type: 'integer' },
          confirmDestructive: { type: 'boolean' },
          atomicBatch: { type: 'boolean' },
          verifyScreenChange: { type: 'boolean', default: true },
          includeImage: { type: 'boolean', default: true },
        },
      },
    },
    {
      name: 'live_cua_point',
      description: 'Freefall-style semantic pointing: click a UI control by label/instruction (e.g. `Click the "Apply" button`) via AT-SPI accessibility targeting through the active safety mode.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['streamId', 'instruction'],
        properties: {
          streamId: { type: 'string' },
          instruction: { type: 'string' },
          role: { type: 'string' },
          confirmDestructive: { type: 'boolean' },
          includeImage: { type: 'boolean', default: true },
        },
      },
    },
    {
      name: 'live_cua_decide',
      description: 'Evaluate predicate, choice (options), or score (levels) questions against the live window & AT-SPI accessibility state without performing any desktop input.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['streamId', 'questions'],
        properties: {
          streamId: { type: 'string' },
          fresh: { type: 'boolean' },
          questions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'kind', 'instructions'],
              properties: {
                name: { type: 'string' },
                kind: { type: 'string', enum: ['predicate', 'choice', 'score'] },
                instructions: { type: 'string' },
                pattern: { type: 'string' },
                options: { type: 'array', items: { type: 'string' } },
                levels: { type: 'integer', minimum: 2, maximum: 10 },
              },
            },
          },
        },
      },
    },
    {
      name: 'live_cua_steer',
      description: 'Out-of-band mid-flight interrupt and redirect: immediately preempts any running action burst, bumps generationId, updates instruction/scope, and optionally executes replacement actions/lines.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['streamId'],
        properties: {
          streamId: { type: 'string' },
          instruction: { type: 'string' },
          scope: SCOPE_SCHEMA,
          actions: { type: 'array', items: ACTION_SCHEMA },
          lines: { type: 'array', items: { type: 'string' } },
          coordSpace: { type: 'string', enum: ['pixel', 'unit', 'norm1000'] },
          confirmDestructive: { type: 'boolean' },
          includeImage: { type: 'boolean', default: true },
        },
      },
    },
    {
      name: 'live_cua_set_mode',
      description: 'Switch the stream safety mode while idle (`dry-run`, `guide`, `background`, `drive`).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['streamId', 'mode'],
        properties: {
          streamId: { type: 'string' },
          mode: { type: 'string', enum: MODE_ENUM },
        },
      },
    },
    {
      name: 'live_cua_run_task',
      description: 'Start a tracked numbered task on an active live CUA stream (Freefall run_task parity), running optional actions/lines through the safety gate and recording outcome.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['streamId', 'text'],
        properties: {
          streamId: { type: 'string' },
          text: { type: 'string' },
          mode: { type: 'string', enum: MODE_ENUM },
          actions: { type: 'array', items: ACTION_SCHEMA },
          lines: { type: 'array', items: { type: 'string' } },
          coordSpace: { type: 'string', enum: ['pixel', 'unit', 'norm1000'] },
          confirmDestructive: { type: 'boolean' },
        },
      },
    },
    {
      name: 'live_cua_task_status',
      description: 'Look up one tracked task by its numeric task id.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['streamId', 'id'],
        properties: {
          streamId: { type: 'string' },
          id: { type: 'integer', minimum: 1 },
        },
      },
    },
    {
      name: 'live_cua_tasks',
      description: 'List all active, done, stopped, and failed tasks on a live CUA stream.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['streamId'],
        properties: { streamId: { type: 'string' } },
      },
    },
    {
      name: 'live_cua_status',
      description: 'Inspect stream status, safety mode, generationId, freshFrameRequired flag, observed FPS, ring buffer stats, steer count, and remaining time budget.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { streamId: { type: 'string' } },
      },
    },
    {
      name: 'live_cua_stop',
      description: 'Out-of-band immediate stop. With closeStream=false, cancels running burst/tasks and requires a fresh frame before resuming (Freefall stop semantics). With closeStream=true (default), also shuts down capture loop, clears memory ring buffer, and terminates the driver process.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['streamId'],
        properties: {
          streamId: { type: 'string' },
          reason: { type: 'string' },
          closeStream: { type: 'boolean', default: true },
        },
      },
    },
  ]
}

function formatMcpToolResult(value: unknown) {
  if (!value || typeof value !== 'object') {
    return { content: [{ type: 'text', text: JSON.stringify(value) }] }
  }
  const record = value as Record<string, unknown> & {
    image?: { mediaType: 'image/jpeg' | 'image/png'; data: string }
    burstResult?: { image?: { mediaType: 'image/jpeg' | 'image/png'; data: string } }
  }
  const img = record.image ?? record.burstResult?.image
  const clean: Record<string, unknown> = { ...record }
  delete clean.image
  if (clean.burstResult && typeof clean.burstResult === 'object') {
    const cleanBurst = { ...(clean.burstResult as Record<string, unknown>) }
    delete cleanBurst.image
    clean.burstResult = cleanBurst
  }
  const content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> = [
    { type: 'text', text: JSON.stringify(clean) },
  ]
  if (img?.data) {
    content.push({ type: 'image', data: img.data, mimeType: img.mediaType })
  }
  return { content }
}

export class LiveCuaMcpServer {
  private readonly registry: LiveCuaRegistry
  private readonly ownerSessionId: string
  private serialQueue: Promise<void> = Promise.resolve()

  constructor(createDriver: LiveCuaDriverFactory, ownerSessionId = 'mcp-stdio') {
    this.registry = new LiveCuaRegistry(createDriver)
    this.ownerSessionId = ownerSessionId
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const sid = this.ownerSessionId
    switch (name) {
      case 'live_cua_windows':
        return { windows: await this.registry.listWindows(sid, typeof args.streamId === 'string' ? args.streamId : undefined) }
      case 'live_cua_start':
        return this.registry.start(sid, args as never)
      case 'live_cua_observe':
        return this.registry.observe(sid, args as never)
      case 'live_cua_act':
        return this.registry.act(sid, args as never)
      case 'live_cua_point':
        return this.registry.point(sid, args as never)
      case 'live_cua_decide':
        return this.registry.decide(sid, args as never)
      case 'live_cua_steer':
        return this.registry.steer(sid, args as never)
      case 'live_cua_set_mode':
        return this.registry.setMode(sid, String(args.streamId), args.mode as LiveCuaMode)
      case 'live_cua_run_task':
        return this.registry.runTask(sid, args as never)
      case 'live_cua_task_status':
        return this.registry.taskStatus(sid, String(args.streamId), Number(args.id))
      case 'live_cua_tasks':
        return { tasks: this.registry.listTasks(sid, String(args.streamId)) }
      case 'live_cua_status':
        return typeof args.streamId === 'string' ? this.registry.status(sid, args.streamId) : { streams: this.registry.list(sid) }
      case 'live_cua_stop':
        if (args.closeStream === false) {
          return this.registry.stopActive(sid, String(args.streamId), typeof args.reason === 'string' ? args.reason : 'USER_STOP')
        }
        return this.registry.stop(sid, String(args.streamId), typeof args.reason === 'string' ? args.reason : 'USER_STOP')
      default:
        throw new Error(`UNKNOWN_TOOL: ${name}`)
    }
  }

  async handleRequest(req: JsonRpcRequest): Promise<Record<string, unknown> | null> {
    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return { jsonrpc: '2.0', id: req.id ?? null, error: { code: -32600, message: 'Invalid Request' } }
    }
    // Notifications have no id -> no reply
    if (req.id === undefined) return null

    const params = req.params ?? {}
    try {
      switch (req.method) {
        case 'initialize': {
          const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : '2025-11-25'
          return {
            jsonrpc: '2.0',
            id: req.id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
            },
          }
        }
        case 'ping':
          return { jsonrpc: '2.0', id: req.id, result: {} }
        case 'tools/list':
          return { jsonrpc: '2.0', id: req.id, result: { tools: mcpToolDefinitions() } }
        case 'tools/call': {
          const toolName = typeof params.name === 'string' ? params.name : ''
          const toolArgs = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>
          try {
            const value = await this.callTool(toolName, toolArgs)
            return { jsonrpc: '2.0', id: req.id, result: formatMcpToolResult(value) }
          } catch (error) {
            return {
              jsonrpc: '2.0',
              id: req.id,
              result: {
                isError: true,
                content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
              },
            }
          }
        }
        default:
          return { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } }
      }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      }
    }
  }

  /**
   * Serve line-delimited JSON-RPC over any Readable/Writable stream pair.
   * Preemptive calls (`live_cua_stop`, `live_cua_steer`) bypass the serial queue immediately
   * so an emergency stop or redirect reaches the owner in milliseconds even mid-burst.
   */
  serveStreams(input: Readable, output: Writable): Promise<void> {
    let buffer = ''
    const inFlight = new Set<Promise<void>>()

    const write = (payload: Record<string, unknown>) => {
      if (!output.writableEnded) output.write(JSON.stringify(payload) + '\n')
    }

    const schedule = (line: string) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let req: JsonRpcRequest
      try {
        req = JSON.parse(trimmed) as JsonRpcRequest
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
        return
      }
      const isPreemptive = req.method === 'tools/call'
        && typeof req.params?.name === 'string'
        && PREEMPTIVE_TOOLS.has(req.params.name)

      const run = async () => {
        const reply = await this.handleRequest(req)
        if (reply) write(reply)
      }

      if (isPreemptive) {
        const p = run().finally(() => { inFlight.delete(p) })
        inFlight.add(p)
      } else {
        const p = this.serialQueue.then(run, run).finally(() => { inFlight.delete(p) })
        this.serialQueue = p
        inFlight.add(p)
      }
    }

    return new Promise<void>((resolve) => {
      input.on('data', chunk => {
        buffer += chunk.toString('utf8')
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) schedule(line)
      })
      const finish = async () => {
        if (buffer.trim()) schedule(buffer)
        buffer = ''
        await Promise.allSettled([...inFlight])
        await this.registry.disposeAll()
        resolve()
      }
      input.once('end', () => { void finish() })
      input.once('close', () => { void finish() })
    })
  }

  async dispose(): Promise<void> {
    await this.registry.disposeAll()
  }
}
