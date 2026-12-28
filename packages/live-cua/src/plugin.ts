/**
 * Cordis plugin for Lyapunov's native Freefall + DeskDive-style real-time streaming Computer Use.
 * Registers all 13 Tools + matching Commands (`live_cua_*`), returning DSH ImageBlocks via
 * `attachments.saveImage` alongside structured telemetry.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, validateArgs, ToolArgsError, type ParameterSchemaSpec, type ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-commands'
import { compatibleToolInput } from '../../lyapunov-contracts/src/tool-input.ts'
import { requireSessionId } from '../../lyapunov-contracts/src/session-scope.ts'
import { ComputerUseLinuxMcpDriver } from './linux-driver.ts'
import {
  LiveCuaRegistry,
  type LiveCuaActInput,
  type LiveCuaDecideInput,
  type LiveCuaDriverFactory,
  type LiveCuaObserveInput,
  type LiveCuaPointInput,
  type LiveCuaRunTaskInput,
  type LiveCuaStartInput,
  type LiveCuaSteerInput,
} from './session.ts'
import type { LiveCuaMode } from './types.ts'

export const name = 'lyapunov-live-cua'
export const inject = ['tools', 'commands']

export interface LiveCuaPluginConfig {
  /** Explicit computer-use-linux binary path override. */
  linuxBinaryPath?: string
  /** Optional custom driver factory (for macOS/Windows native bridges or tests). */
  createDriver?: LiveCuaDriverFactory
}

const modeEnum = ['dry-run', 'guide', 'background', 'drive']

const scopeSchema = {
  type: 'object' as const,
  additionalProperties: false as const,
  properties: {
    windowId: { type: 'integer' as const },
    appId: { type: 'string' as const },
    title: { type: 'string' as const },
    monitor: { type: 'integer' as const },
    fullScreen: { type: 'boolean' as const },
  },
}

const actionSchema = {
  type: 'object' as const,
  additionalProperties: false as const,
  properties: {
    kind: { type: 'string' as const, required: true as const, enum: ['click', 'point', 'type_text', 'press_key', 'scroll', 'drag', 'activate_window', 'sleep'] },
    x: { type: 'number' as const },
    y: { type: 'number' as const },
    button: { type: 'string' as const, enum: ['left', 'right', 'middle'] },
    clickCount: { type: 'integer' as const },
    relative: { type: 'boolean' as const },
    delivery: { type: 'string' as const, enum: ['focus', 'background'] },
    instruction: { type: 'string' as const },
    role: { type: 'string' as const },
    text: { type: 'string' as const },
    key: { type: 'string' as const },
    direction: { type: 'string' as const, enum: ['up', 'down', 'left', 'right'] },
    pages: { type: 'number' as const },
    startX: { type: 'number' as const },
    startY: { type: 'number' as const },
    endX: { type: 'number' as const },
    endY: { type: 'number' as const },
    ms: { type: 'number' as const },
  },
}

const windowsParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: { streamId: { type: 'string' } },
  },
}

const startParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      scope: { ...scopeSchema, required: true },
      mode: { type: 'string', enum: modeEnum },
      instruction: { type: 'string' },
      streamId: { type: 'string' },
      includeImage: { type: 'boolean' },
      config: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fps: { type: 'number' },
          format: { type: 'string', enum: ['jpeg', 'png'] },
          quality: { type: 'integer' },
          maxWidth: { type: 'integer' },
          maxHeight: { type: 'integer' },
          maxDurationS: { type: 'number' },
          maxBurstActions: { type: 'integer' },
          ringSize: { type: 'integer' },
          raiseWindow: { type: 'boolean' },
        },
      },
    },
  },
}

const observeParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      streamId: { type: 'string', required: true },
      fresh: { type: 'boolean' },
      includeImage: { type: 'boolean' },
      includeFocusedWindow: { type: 'boolean' },
    },
  },
}

const actParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      streamId: { type: 'string', required: true },
      actions: { type: 'array', items: actionSchema },
      lines: { type: 'array', items: { type: 'string' } },
      coordSpace: { type: 'string', enum: ['pixel', 'unit', 'norm1000'] },
      expectedGenerationId: { type: 'integer' },
      confirmDestructive: { type: 'boolean' },
      atomicBatch: { type: 'boolean' },
      verifyScreenChange: { type: 'boolean' },
      includeImage: { type: 'boolean' },
    },
  },
}

const pointParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      streamId: { type: 'string', required: true },
      instruction: { type: 'string', required: true },
      role: { type: 'string' },
      confirmDestructive: { type: 'boolean' },
      includeImage: { type: 'boolean' },
    },
  },
}

const decideParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      streamId: { type: 'string', required: true },
      fresh: { type: 'boolean' },
      questions: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true },
            kind: { type: 'string', required: true, enum: ['predicate', 'choice', 'score'] },
            instructions: { type: 'string', required: true },
            pattern: { type: 'string' },
            options: { type: 'array', items: { type: 'string' } },
            levels: { type: 'integer' },
          },
        },
      },
    },
  },
}

const steerParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      streamId: { type: 'string', required: true },
      instruction: { type: 'string' },
      scope: scopeSchema,
      actions: { type: 'array', items: actionSchema },
      lines: { type: 'array', items: { type: 'string' } },
      coordSpace: { type: 'string', enum: ['pixel', 'unit', 'norm1000'] },
      confirmDestructive: { type: 'boolean' },
      includeImage: { type: 'boolean' },
    },
  },
}

const setModeParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      streamId: { type: 'string', required: true },
      mode: { type: 'string', required: true, enum: modeEnum },
    },
  },
}

const runTaskParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      streamId: { type: 'string', required: true },
      text: { type: 'string', required: true },
      mode: { type: 'string', enum: modeEnum },
      actions: { type: 'array', items: actionSchema },
      lines: { type: 'array', items: { type: 'string' } },
      coordSpace: { type: 'string', enum: ['pixel', 'unit', 'norm1000'] },
      confirmDestructive: { type: 'boolean' },
    },
  },
}

const taskStatusParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      streamId: { type: 'string', required: true },
      id: { type: 'integer', required: true },
    },
  },
}

const tasksParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: { streamId: { type: 'string', required: true } },
  },
}

const statusParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: { streamId: { type: 'string' } },
  },
}

const stopParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      streamId: { type: 'string', required: true },
      reason: { type: 'string' },
      closeStream: { type: 'boolean' },
    },
  },
}

interface AttachmentSaver {
  saveImage?: (data: Uint8Array, mediaType: string) => Promise<unknown>
}

async function attachFrameImage(ctx: Context, value: unknown): Promise<unknown> {
  if (!value || typeof value !== 'object') return value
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
  if (!img?.data) return clean
  const attachments = (ctx as { get?: (name: string) => unknown }).get?.('attachments') as AttachmentSaver | undefined
  if (attachments?.saveImage) {
    try {
      const saved = await attachments.saveImage(Buffer.from(img.data, 'base64'), img.mediaType)
      return { ...clean, __liveCuaAttachment: saved }
    } catch {
      // Attachment storage unavailable; keep structured telemetry without failing live frame read.
    }
  }
  return clean
}

function renderWithOptionalImage(value: unknown): ContentBlock[] {
  if (!value || typeof value !== 'object') {
    return [{ type: 'text', text: JSON.stringify(value) }]
  }
  const { __liveCuaAttachment: attachment, ...visible } = value as Record<string, unknown>
  const blocks: ContentBlock[] = [{ type: 'text', text: JSON.stringify(visible) }]
  if (attachment) {
    blocks.push({ type: 'image', attachment: attachment as never })
  }
  return blocks
}

export function apply(ctx: Context, config: LiveCuaPluginConfig = {}): LiveCuaRegistry {
  const createDriver: LiveCuaDriverFactory = config.createDriver ?? (() => {
    if (process.platform === 'linux') {
      return new ComputerUseLinuxMcpDriver({ binaryPath: config.linuxBinaryPath })
    }
    throw new Error(
      `LIVE_CUA_DRIVER_UNAVAILABLE: built-in Linux live streaming driver does not run on ${process.platform}; use DSH native ui-cua (cua_run_code) on macOS/Windows or supply a custom LiveCuaDriver`,
    )
  })

  const registry = new LiveCuaRegistry(createDriver)
  ctx.effect(() => () => registry.disposeAll())

  const registerBoth = <TInput>(
    toolName: string,
    description: string,
    parameters: ParameterSchemaSpec,
    hint: string,
    run: (input: TInput, exec: Partial<ToolExecution>) => Promise<unknown> | unknown,
  ) => {
    const validated = async (input: TInput, exec: Partial<ToolExecution>) => {
      const errors = validateArgs(parameters, { input })
      if (errors.length) throw new ToolArgsError(errors)
      return await run(input, exec)
    }
    ctx.tools.register(compatibleToolInput(defineTool({
      name: toolName,
      description,
      parameters,
      output: {
        schema: { type: 'json' },
        render: (_args, value) => renderWithOptionalImage(value),
      },
      execute: async (args, exec) => await attachFrameImage(ctx, await validated(args.input as unknown as TInput, exec)) as never,
    })))
    ctx.commands.register({
      name: toolName,
      description,
      input: { hint },
      handler: async invocation => {
        try {
          const parsed = invocation.rawInput.trim() ? JSON.parse(invocation.rawInput) : {}
          const value = await validated(parsed as TInput, { agent: invocation.agent, signal: invocation.signal })
          const blocks = renderWithOptionalImage(value)
          return { kind: 'success', text: blocks[0]?.type === 'text' ? blocks[0].text : JSON.stringify(value) }
        } catch (error) {
          return { kind: 'error', text: String(error) }
        }
      },
    })
  }

  registerBoth<{ streamId?: string }>(
    'live_cua_windows',
    'List visible desktop windows (windowId, appId, title, pid, focused) to select an explicit Live CUA scope.',
    windowsParameters,
    'optional {streamId} JSON',
    async (input, exec) => ({ windows: await registry.listWindows(requireSessionId(exec.agent, 'live_cua_windows'), input.streamId, exec.signal) }),
  )

  registerBoth<LiveCuaStartInput>(
    'live_cua_start',
    'Start a Freefall/DeskDive-style continuous screen/window stream with warm driver process, JPEG ring buffer, SHA-256 change detection, and 4-mode safety gate (defaults to dry-run). Requires explicit scope (windowId, appId, title, monitor, or fullScreen: true).',
    startParameters,
    'scope/mode/config JSON',
    (input, exec) => registry.start(requireSessionId(exec.agent, 'live_cua_start'), input),
  )

  registerBoth<LiveCuaObserveInput>(
    'live_cua_observe',
    'Read the latest live screen frame from the warm ring buffer (or force fresh capture with fresh:true), returning image block, frame age, SHA-256 change flag, mode, generationId, and focused window.',
    observeParameters,
    'streamId JSON',
    (input, exec) => registry.observe(requireSessionId(exec.agent, 'live_cua_observe'), input),
  )

  registerBoth<LiveCuaActInput>(
    'live_cua_act',
    'Execute validated structured actions or Freefall DSL lines (`click 500 320`, `type "hi"`, `key Return`, `point "Apply"`) through the safety gate in the active mode. Supports pixel/unit/norm1000 coordinates, native run_batch, and destructive confirmation gating.',
    actParameters,
    'streamId/actions|lines JSON',
    (input, exec) => registry.act(requireSessionId(exec.agent, 'live_cua_act'), input, exec.signal),
  )

  registerBoth<LiveCuaPointInput>(
    'live_cua_point',
    'Freefall-style semantic pointing: click a UI control by label/instruction (e.g. `Click the "Apply" button`) via AT-SPI through the active safety mode.',
    pointParameters,
    'streamId/instruction JSON',
    (input, exec) => registry.point(requireSessionId(exec.agent, 'live_cua_point'), input, exec.signal),
  )

  registerBoth<LiveCuaDecideInput>(
    'live_cua_decide',
    'Evaluate predicate, choice, or score questions against the live window & AT-SPI state without performing any desktop input.',
    decideParameters,
    'streamId/questions JSON',
    (input, exec) => registry.decide(requireSessionId(exec.agent, 'live_cua_decide'), input),
  )

  registerBoth<LiveCuaSteerInput>(
    'live_cua_steer',
    'Mid-flight interrupt and redirect: immediately preempts any running action burst, bumps generationId, updates scope/instruction, and optionally runs replacement actions/lines.',
    steerParameters,
    'streamId/instruction/actions|lines JSON',
    (input, exec) => registry.steer(requireSessionId(exec.agent, 'live_cua_steer'), input, exec.signal),
  )

  registerBoth<{ streamId: string; mode: LiveCuaMode }>(
    'live_cua_set_mode',
    'Switch the stream safety mode while idle (`dry-run`, `guide`, `background`, `drive`).',
    setModeParameters,
    'streamId/mode JSON',
    (input, exec) => registry.setMode(requireSessionId(exec.agent, 'live_cua_set_mode'), input.streamId, input.mode),
  )

  registerBoth<LiveCuaRunTaskInput>(
    'live_cua_run_task',
    'Start a tracked numbered task on an active live CUA stream (Freefall run_task parity), running optional actions/lines through the safety gate.',
    runTaskParameters,
    'streamId/text JSON',
    (input, exec) => registry.runTask(requireSessionId(exec.agent, 'live_cua_run_task'), input, exec.signal),
  )

  registerBoth<{ streamId: string; id: number }>(
    'live_cua_task_status',
    'Inspect one tracked task by its numeric id.',
    taskStatusParameters,
    'streamId/id JSON',
    (input, exec) => registry.taskStatus(requireSessionId(exec.agent, 'live_cua_task_status'), input.streamId, input.id),
  )

  registerBoth<{ streamId: string }>(
    'live_cua_tasks',
    'List all tracked tasks and outcomes on an active live CUA stream.',
    tasksParameters,
    'streamId JSON',
    (input, exec) => ({ tasks: registry.listTasks(requireSessionId(exec.agent, 'live_cua_tasks'), input.streamId) }),
  )

  registerBoth<{ streamId?: string }>(
    'live_cua_status',
    'Inspect active live CUA stream status, safety mode, generationId, observed FPS, ring buffer stats, steer latency, and remaining budget.',
    statusParameters,
    'optional {streamId} JSON',
    (input, exec) => {
      const sid = requireSessionId(exec.agent, 'live_cua_status')
      return input.streamId ? registry.status(sid, input.streamId) : { streams: registry.list(sid) }
    },
  )

  registerBoth<{ streamId: string; reason?: string; closeStream?: boolean }>(
    'live_cua_stop',
    'Immediately halt running burst/tasks (closeStream=false requires a fresh frame to resume) or close the entire stream, clear memory frame ring buffer, and tear down the driver process (closeStream=true default).',
    stopParameters,
    'streamId JSON',
    (input, exec) => {
      const sid = requireSessionId(exec.agent, 'live_cua_stop')
      return input.closeStream === false
        ? registry.stopActive(sid, input.streamId, input.reason)
        : registry.stop(sid, input.streamId, input.reason)
    },
  )

  return registry
}
