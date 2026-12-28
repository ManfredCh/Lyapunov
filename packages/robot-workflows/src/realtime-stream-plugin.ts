/**
 * Cordis plugin wiring for Skydive-style full-duplex real-time streaming robot control.
 * Exposes identical Tool and Command surfaces backed by one session-scoped RealtimeStreamRegistry.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, validateArgs, ToolArgsError, type ParameterSchemaSpec, type ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-commands'
import { compatibleToolInput } from '../../lyapunov-contracts/src/tool-input.ts'
import { requireWritableScene } from '../../scene-kit/src/plugin.ts'
import { requireSessionId } from '../../lyapunov-contracts/src/session-scope.ts'
import { simWorldsFor } from '../../sim-contract/src/index.ts'
import {
  RealtimeStreamRegistry,
  type RealtimeStreamPushInput,
  type RealtimeStreamRedirectInput,
  type RealtimeStreamStartInput,
} from './realtime-stream.ts'

const chunkSchema = {
  type: 'object' as const,
  additionalProperties: false as const,
  properties: {
    kind: { type: 'string' as const, required: true as const, enum: ['joint', 'gripper'] },
    positions: { type: 'array' as const, items: { type: 'number' as const } },
    holdS: { type: 'number' as const },
    widthM: { type: 'number' as const },
    durationS: { type: 'number' as const },
    emptyGraspThresholdM: { type: 'number' as const },
    label: { type: 'string' as const },
  },
}

const startParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      worldId: { type: 'string', required: true },
      robotId: { type: 'string', required: true },
      expectedGeneration: { type: 'integer', required: true },
      jointNames: { type: 'array', items: { type: 'string' } },
      target: { ...chunkSchema, required: true },
      queue: { type: 'array', items: chunkSchema },
      partialJointVector: { type: 'boolean' },
      streamId: { type: 'string' },
      limits: {
        type: 'object',
        additionalProperties: false,
        properties: {
          maxVelocity: { type: 'number' },
          maxAcceleration: { type: 'number' },
          maxJerk: { type: 'number' },
          tickDtS: { type: 'number' },
          positionTolerance: { type: 'number' },
          velocityTolerance: { type: 'number' },
          maxDurationS: { type: 'number' },
          maxTicks: { type: 'integer' },
          keepAliveWhileIdle: { type: 'boolean' },
          idleTimeoutMs: { type: 'number' },
        },
      },
      visualServo: {
        type: 'object',
        additionalProperties: false,
        properties: {
          everyTicks: { type: 'integer' },
          deadband: { type: 'number' },
          maxStepCorrection: { type: 'number' },
        },
      },
    },
  },
}

const redirectParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      streamId: { type: 'string', required: true },
      expectedGeneration: { type: 'integer' },
      target: { ...chunkSchema, required: true },
      replaceQueue: { type: 'boolean' },
      queue: { type: 'array', items: chunkSchema },
    },
  },
}

const pushParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      streamId: { type: 'string', required: true },
      expectedGeneration: { type: 'integer' },
      chunks: { type: 'array', required: true, items: chunkSchema },
    },
  },
}

const statusParameters: ParameterSchemaSpec = {
  input: {
    type: 'object',
    required: true,
    additionalProperties: false,
    properties: {
      streamId: { type: 'string' },
    },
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
    },
  },
}

export function applyRealtimeStream(ctx: Context): RealtimeStreamRegistry {
  const registry = new RealtimeStreamRegistry()
  ctx.effect(() => () => registry.disposeAll())

  const registerBoth = <TInput>(
    name: string,
    description: string,
    parameters: ParameterSchemaSpec,
    hint: string,
    run: (input: TInput, exec: Partial<ToolExecution>) => Promise<unknown> | unknown,
  ) => {
    const validated = async (input: TInput, exec: Partial<ToolExecution>) => {
      if (name !== 'realtime_stream_status' && name !== 'realtime_stream_stop') requireWritableScene(ctx, exec.agent, name)
      const errors = validateArgs(parameters, { input })
      if (errors.length) throw new ToolArgsError(errors)
      return await run(input, exec)
    }
    ctx.tools.register(compatibleToolInput(defineTool({
      name,
      description,
      parameters,
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args, exec) => JSON.parse(JSON.stringify(await validated(args.input as unknown as TInput, exec))),
    })))
    ctx.commands.register({
      name,
      description,
      input: { hint },
      handler: async invocation => {
        try {
          const parsed = invocation.rawInput.trim() ? JSON.parse(invocation.rawInput) : {}
          return { kind: 'success', text: JSON.stringify(await validated(parsed as TInput, { agent: invocation.agent })) }
        } catch (error) {
          return { kind: 'error', text: String(error) }
        }
      },
    })
  }

  registerBoth<RealtimeStreamStartInput>(
    'realtime_stream_start',
    'Start a Skydive-style full-duplex real-time robot control stream on an open world. Begins bounded-jerk C2 trajectory execution immediately on the first target chunk without waiting for a full horizon; supports mid-flight redirect via realtime_stream_redirect and streaming phase append via realtime_stream_push. Strictly zero-oracle (proprioception + calibrated sensors only).',
    startParameters,
    'worldId/robotId/expectedGeneration/target JSON',
    async (input, exec) => {
      const sessionId = requireSessionId(exec.agent, 'realtime_stream_start')
      const sim = simWorldsFor(ctx, exec.agent)
      const guard=()=>{
        if(ctx.get('policyControl')?.busy(sessionId,input.worldId,input.robotId)||ctx.get('robotControl')?.busy(sessionId,input.worldId,input.robotId))throw Error('DIRECT_CONTROL_BUSY')
      }
      guard()
      return registry.start(sessionId, sim, input, undefined, guard)
    },
  )

  registerBoth<RealtimeStreamRedirectInput>(
    'realtime_stream_redirect',
    'Preempt an active real-time control stream mid-flight with a new target. Smoothly blends from the robot live velocity and acceleration without stopping first or violating joint limits, and reports measured redirect latency.',
    redirectParameters,
    'streamId/target JSON',
    (input, exec) => {
      const sessionId = requireSessionId(exec.agent, 'realtime_stream_redirect')
      if(ctx.get('robotControl')?.ownsStream(input.streamId))throw Error('DIRECT_HUMAN_PRIORITY')
      return registry.redirect(sessionId, input)
    },
  )

  registerBoth<RealtimeStreamPushInput>(
    'realtime_stream_push',
    'Append subsequent joint or gripper chunks to a running or holding real-time control stream without interrupting the in-flight segment.',
    pushParameters,
    'streamId/chunks JSON',
    (input, exec) => {
      const sessionId = requireSessionId(exec.agent, 'realtime_stream_push')
      if(ctx.get('robotControl')?.ownsStream(input.streamId))throw Error('DIRECT_HUMAN_PRIORITY')
      return registry.push(sessionId, input)
    },
  )

  registerBoth<{ streamId?: string }>(
    'realtime_stream_status',
    'Inspect real-time stream state, joint convergence, redirect latency, queue length, and grasp anomaly telemetry for the current session. Control targetReached is distinct from physical task success.',
    statusParameters,
    'optional {streamId} JSON',
    (input, exec) => {
      const sessionId = requireSessionId(exec.agent, 'realtime_stream_status')
      return input.streamId ? registry.status(sessionId, input.streamId) : { streams: registry.list(sessionId) }
    },
  )

  registerBoth<{ streamId: string; reason?: string }>(
    'realtime_stream_stop',
    'Immediately halt a real-time control stream and stop the robot actuators without closing the simulation world or modifying the Scene document.',
    stopParameters,
    'streamId JSON',
    (input, exec) => {
      const sessionId = requireSessionId(exec.agent, 'realtime_stream_stop')
      return registry.stop(sessionId, input.streamId, input.reason)
    },
  )

  return registry
}
