import type { Context } from '@deepseek-ai/cordis'
import { setTimeout as wait } from 'node:timers/promises'
import { assertGaitGoal } from './async-plan.ts'
import { defineTool, type ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-jobs'
import { compatibleToolInput } from '../../lyapunov-contracts/src/tool-input.ts'
import { requireSessionId } from '../../lyapunov-contracts/src/session-scope.ts'
import { requireWritableScene, sceneOperationsFor } from '../../scene-kit/src/plugin.ts'
import { simWorldsFor } from '../../sim-contract/src/index.ts'
import { validObjectQuery, type BoundSource, type RobotControl } from '../../sim-contract/src/control-sources.ts'
import { DirectController, type DirectOwner, type DirectPorts } from './direct-control.ts'
import { stopIntent, type ControlProfile, type ControlTarget } from './direct-program.ts'
import { compileDraft } from './direct-draft.ts'
import { modelDecision, captureFrame } from './direct-model.ts'
import type { RealtimeStreamRegistry } from './realtime-stream.ts'
import type { TcpMoveInput } from './move-tcp.ts'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap {
    robot_direct: 'robot_direct'
  }
}
type Action = 'draft' | 'vision' | 'load' | 'start' | 'steer' | 'stop' | 'status' | 'unload'
type Payload = ControlTarget & { action: Action; controlId?: string; profile?: ControlProfile; focus?: string }
type TcpOperation = (
  input: TcpMoveInput,
  parent: Partial<ToolExecution>,
  signal: AbortSignal,
) => Promise<{ status: string; reason?: string }>
const key = (session: string, worldId: string, entityId: string) => JSON.stringify([session, worldId, entityId])
const validId = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0 && s.length < 512
const plain = (v: unknown) => JSON.parse(JSON.stringify(v))
function validateProfile(p: ControlProfile) {
  if (
    !p ||
    !['local', 'session'].includes(p.planner) ||
    (p.program !== undefined && (typeof p.program !== 'string' || p.program.length > 4096))
  )
    throw Error('DIRECT_PROFILE_INVALID')
  if (Object.keys(p).some((key) => !['planner', 'program', 'policy', 'vla', 'vision', 'supervisor', 'wam', 'live', 'mission'].includes(key)))
    throw Error('DIRECT_PROFILE_INVALID')
  for (const id of [p.policy, p.vla]) {
    if (
      id !== undefined &&
      (!id ||
        ![id.provider, id.modelId, id.revision].every(validId) ||
        Object.keys(id).some((k) => !['provider', 'modelId', 'revision'].includes(k)))
    )
      throw Error('DIRECT_SOURCE_IDENTITY_REQUIRED')
  }
  if (
    p.vision !== undefined &&
    (!p.vision || !validId(p.vision.camera) || Object.keys(p.vision).length !== 1 || p.planner !== 'session' || p.vla)
  )
    throw Error('DIRECT_CAMERA_INVALID')
  if (p.mission !== undefined) {
    const m = p.mission
    if (!m || p.planner !== 'session' || !p.policy || p.vla ||
        !Number.isSafeInteger(m.maxRounds) || m.maxRounds < 1 || m.maxRounds > 256 ||
        !Number.isSafeInteger(m.maxSeconds) || m.maxSeconds < 1 || m.maxSeconds > 1800 ||
        Object.keys(m).some(k => k !== 'maxSeconds' && k !== 'maxRounds'))
      throw Error('DIRECT_MISSION_INVALID')
  }
  if (p.live !== undefined) {
    const v = p.live
    if (!v || !p.policy || p.vla || !validId(v.camera) || v.camera.length > 128 ||
        /[\x00-\x1f]/.test(v.camera) || !['red', 'green', 'blue'].includes(v.color) ||
        (v.query !== undefined && !validObjectQuery(v.query)) ||
        !Number.isFinite(v.targetArea) || v.targetArea < .001 || v.targetArea > .8 ||
        !Number.isInteger(v.interval) || v.interval < 2 || v.interval > 25 ||
        Object.keys(v).some(key=>!['camera','color','query','interval','targetArea'].includes(key)))
      throw Error('DIRECT_VISUAL_PROFILE_INVALID')
  }
  return structuredClone(p)
}

/** 控制器属于现有会话的一个 world/entity。加载只读预检，只有 start/steer 允许动作。 */
export function applyDirectControl(
  ctx: Context,
  streams: RealtimeStreamRegistry,
  moveTcp: TcpOperation,
  captureRoot?: string,
) {
  const loaded = new Map<string, DirectController>()
  const loading = new Set<string>()
  const pending = new Map<string, symbol>()
  let disposed = false
  const read: RobotControl['read'] = (session, t) => {
    const c = loaded.get(key(session, t.worldId, t.entityId))
    return c?.matches(t) ? c.status() : null
  }
  const busy: RobotControl['busy'] = (session, world, entity) =>
    Boolean(loaded.get(key(session, world, entity))?.active || streams.active(session, world, entity))
  ctx.reflect.provide('robotControl', {
    busy,
    read,
    ownsStream: (id: string) => [...loaded.values()].some((c) => c.ownsStream(id)),
  })
  const operate = async (input: Payload, parent: Partial<ToolExecution>, signal: AbortSignal, owner: DirectOwner) => {
    const agent = parent.agent,
      session = requireSessionId(agent, '机器人直接控制')
    if (!agent || disposed) throw Error('DIRECT_UNAVAILABLE')
    const captureScope = captureRoot === undefined ? undefined : { captureRoot, session }
    const { sceneId, worldId, entityId, expectedRevision, expectedGeneration, controlId, action } = input
    if (
      ![sceneId, worldId, entityId].every(validId) ||
      ![expectedGeneration, expectedRevision].every((n) => Number.isSafeInteger(n) && n >= 0)
    )
      throw Error('DIRECT_TARGET_REQUIRED')
    const t = { sceneId, worldId, entityId, expectedRevision, expectedGeneration }
    const k = key(session, worldId, entityId)
    const existing = loaded.get(k)
    if (action === 'status') return read(session, t)
    if (action === 'stop' && existing && existing.id === controlId && existing.matches(t)) {
      pending.delete(k)
      return existing.stop('USER_STOP')
    }
    const sim = simWorldsFor(ctx, agent)
    const policyBusy = () => ctx.get('policyControl')?.busy(session, worldId, entityId)
    // 只回收失效实例的租约，旧世界的迟到回执不能影响用户后来绑定的策略。
    const invalidate = (code: string): never => {
      const c = loaded.get(k)
      if (c?.matches(t)) {
        const policy = c.status().profile.policy
        if (policy) ctx.get('policyControl')?.releaseWarm?.(agent, { kind: 'policy', identity: policy, target: t })
      }
      throw Error(code)
    }
    const checkBinding = async () => {
      if (disposed) throw Error('DIRECT_UNAVAILABLE')
      const world = (await sim.listWorlds()).find((w) => w.worldId === worldId)
      if (
        !world ||
        !['ready', 'running'].includes(world.status) ||
        world.sceneId !== sceneId ||
        world.worldGeneration !== expectedGeneration ||
        world.appliedSceneRevision !== expectedRevision
      )
        return invalidate('DIRECT_WORLD_MISMATCH')
      if (world.engineId !== 'official-suite') {
        const snapshot = await sceneOperationsFor(ctx, agent).scene.snapshot(sceneId)
        if (snapshot.revision !== expectedRevision || !snapshot.entities.some((e) => e.entityId === entityId))
          invalidate('DIRECT_SCENE_CHANGED')
      }
    }
    if (action === 'vision') {
      if (owner !== 'human' || !input.profile?.vision) throw Error('DIRECT_EXPLICIT_MODEL_SELECTION_REQUIRED')
      requireWritableScene(ctx, agent, '检查机器人相机')
      const p = validateProfile(input.profile)
      await checkBinding()
      const { route } = await modelDecision(ctx, agent, sim, p, signal, captureScope)
      await captureFrame(sim, t, p.vision!.camera, signal, captureScope)
      return { route }
    }
    if (action === 'load' || action === 'draft') {
      if (action === 'draft' && (owner !== 'human' || input.profile?.planner !== 'session'))
        throw Error('DIRECT_EXPLICIT_MODEL_SELECTION_REQUIRED')
      if (action === 'draft' && (!input.profile?.policy || input.profile.vla)) throw Error('DIRECT_DRAFT_POLICY_REQUIRED')
      if (busy(session, worldId, entityId) || loading.has(k) || pending.has(k) || policyBusy())
        throw Error('DIRECT_CONTROL_BUSY')
      if (existing?.owner === 'human' && owner === 'agent') throw Error('DIRECT_HUMAN_PRIORITY')
      requireWritableScene(ctx, agent, '加载机器人直接控制')
      const p = validateProfile(input.profile ?? { planner: 'local' })
      // 不允许工具参数自行激活额外的模型请求，带图像的路由须在工作台显式加载。
      if ((p.planner === 'session' || p.live?.query) && owner !== 'human') throw Error('DIRECT_EXPLICIT_MODEL_SELECTION_REQUIRED')
      loading.add(k)
      try {
        await checkBinding()
        const source = (kind: BoundSource['kind']): BoundSource => {
          if (!p[kind]) throw Error('DIRECT_SOURCE_NOT_BOUND')
          return { kind, identity: p[kind]!, target: t }
        }
        const policies = () => {
          const service = ctx.get('policyControl')
          if (!service) throw Error('DIRECT_POLICY_PROVIDER_UNAVAILABLE')
          return service
        }
        const ports: DirectPorts = {
          sessionId: session,
          sim,
          assertWritable: () => requireWritableScene(ctx, agent, '机器人直接控制'),
          checkBinding,
          checkSource: (kind) => policies().check(agent, source(kind)),
          runSource: (step, abort, sequence, onProgress) =>
            policies().execute(
              agent,
              source(step.op),
              sequence ? sequence.segments.reduce((duration, segment) => duration + segment.seconds, 0) : step.seconds,
              step.op === 'policy' ? step.command : undefined,
              abort,
              sequence,
              () => requireWritableScene(ctx, agent, '机器人连续控制'),
              onProgress,
            ),
          tcp: async (deltaM, abort) => {
            const res = await moveTcp({ worldId, robotId: entityId, expectedGeneration, deltaM }, { agent }, abort)
            if (res.status !== 'completed') throw Error(res.reason ?? 'DIRECT_TCP_INCOMPLETE')
          },
          ...(await modelDecision(ctx, agent, sim, p, signal, captureScope, action === 'draft' ? 'draft' : 'direct')),
        }
        const controller = await DirectController.load(ports, streams, t, p, owner)
        signal.throwIfAborted()
        if (disposed || agent.ctx.fiber.uid === null || busy(session, worldId, entityId) || policyBusy())
          throw Error('DIRECT_CONTROL_BUSY')
        if (action === 'draft') {
          const focus = typeof input.focus === 'string' ? input.focus.trim() : ''
          if (!focus || focus.length > 1024 || stopIntent(focus)) throw Error('DIRECT_FOCUS_INVALID')
          if (!ports.decide || !ports.route) throw Error('DIRECT_MODEL_REQUIRED')
          assertGaitGoal(focus, p.live?.query)
          const snapshot = { ...controller.status(), focus }
          const proposal = await ports.decide(snapshot, signal)
          signal.throwIfAborted()
          ports.assertWritable()
          await checkBinding()
          await ports.checkSource('policy')
          signal.throwIfAborted()
          if (disposed || agent.ctx.fiber.uid === null || busy(session, worldId, entityId) || policyBusy())
            throw Error('DIRECT_CONTROL_BUSY')
          // 不注册控制器，也不替换已有控制器。用户确认草稿后再走 load 和 start。
          return { ...compileDraft(proposal, snapshot, focus), route: ports.route }
        }
        if (p.policy && !p.vla && owner === 'human') {
          // 模型请求前完成只读资源准备。决策时重新采集，禁止用准备帧代替当前观测。
          const bound = source('policy')
          try {
            if (p.vision && sim.captureControlRgb)
              await captureFrame(sim, t, p.vision.camera, signal, captureScope)
            if (p.live) {
              const camera = { entityId, expectedGeneration, camera: p.live.camera }
              const {query, color} = p.live
              // 模型第一次加载图像编码器可能超过有效帧时限。预检只重采一次，
              // 不延长帧的运动有效期，也不把预检结果传给执行中的伺服。
              const probe = async () => query
                ? sim.trackObject?.(worldId, { ...camera, query })
                : sim.trackColor?.(worldId, { ...camera, color })
              const deadline = performance.now() + 3000
              let retries = 0
              let sample: Awaited<ReturnType<typeof probe>>
              for (;;) {
                signal.throwIfAborted()
                try {
                  sample = await probe()
                  break
                } catch (error) {
                  const code = (error as { code?: string } | null)?.code
                  // 超时只表示控制端已丢弃旧帧，采集线程可能还没有清空请求槽。
                  if (!query || performance.now() >= deadline ||
                      !(code === 'S1_OBJECT_BUSY' || (code === 'S1_OBJECT_TIMEOUT' && retries++ === 0))) throw error
                  await wait(80, undefined, { signal })
                  ports.assertWritable()
                  await checkBinding()
                }
              }
              if (!sample) throw Error('DIRECT_VISUAL_PROVIDER_UNAVAILABLE')
              if (sample.worldId !== worldId || sample.generation !== expectedGeneration ||
                  sample.sceneRevision !== expectedRevision) throw Error('DIRECT_IMAGE_MISMATCH')
            }
            signal.throwIfAborted()
            await policies().warm?.(agent, bound, signal)
            signal.throwIfAborted()
            ports.assertWritable()
            await checkBinding()
            if (disposed || agent.ctx.fiber.uid === null || busy(session, worldId, entityId) || policyBusy())
              throw Error('DIRECT_CONTROL_BUSY')
          } catch (error) {
            ctx.get('policyControl')?.releaseWarm?.(agent, bound)
            throw error
          }
        }
        loaded.set(k, controller)
        agent.ctx.effect(() => async () => {
          if (loaded.get(k) !== controller) return
          if (p.policy) ctx.get('policyControl')?.releaseWarm?.(agent, source('policy'))
          pending.delete(k)
          await controller.stop('SESSION_CLOSED')
          if (loaded.get(k) === controller) loaded.delete(k)
        })
        return controller.status()
      } finally {
        loading.delete(k)
      }
    }
    if (!existing || existing.id !== controlId || !existing.matches(t))
      throw Error('DIRECT_CONTROL_STALE: 请重新加载控制器')
    if (owner === 'agent' && existing.owner === 'human') throw Error('DIRECT_HUMAN_PRIORITY')
    if (loading.has(k)) throw Error('DIRECT_CONTROL_BUSY')
    if (action === 'unload') {
      if (existing.active) throw Error('DIRECT_STOP_REQUIRED')
      const policy = existing.status().profile.policy
      if (policy) ctx.get('policyControl')?.releaseWarm?.(agent, { kind:'policy', identity:policy, target:t })
      pending.delete(k)
      loaded.delete(k)
      return null
    }
    const focus = input.focus ?? ''
    if (typeof focus !== 'string') throw Error('DIRECT_FOCUS_INVALID')
    if (stopIntent(focus)) {
      pending.delete(k)
      return existing.stop('USER_STOP')
    }
    if (action !== 'start' && action !== 'steer') throw Error('DIRECT_INVALID_ACTION')
    requireWritableScene(ctx, agent, '机器人连续控制')
    if (action === 'start' && pending.has(k)) throw Error('DIRECT_CONTROL_BUSY')
    // 人工改令已经核对实例与权限。正在执行策略时先撤销旧意图的下发资格；
    // 这里不直接发新动作，控制循环必须重新通过 checkBinding 与真实姿态复读。
    // 关节流的原地重定向仍走下面的同步绑定复核。
    if (action === 'steer' && owner === 'human') {
      const current = existing.status()
      if (current.phase === 'running' && (current.current === 'policy' || current.current === 'vla' || current.current === 'decide')) {
        signal.throwIfAborted()
        pending.delete(k)
        const result = await existing.steer(focus, owner)
        await checkBinding()
        signal.throwIfAborted()
        if (loaded.get(k) !== existing || existing.status().intent !== result.intent)
          throw Error('DIRECT_INTENT_REPLACED')
        return result
      }
    }
    const admission = Symbol('control-intent')
    pending.set(k, admission)
    try {
      await checkBinding()
      signal.throwIfAborted()
      if (pending.get(k) !== admission || loaded.get(k) !== existing) throw Error('DIRECT_INTENT_REPLACED')
    } finally {
      if (pending.get(k) === admission) pending.delete(k)
    }
    if (action === 'steer') return existing.steer(focus, owner)
    existing.validateStart(focus, owner)
    if (loaded.get(k) !== existing || loading.has(k) || busy(session, worldId, entityId) || policyBusy())
      throw Error('DIRECT_CONTROL_BUSY')
    const jobId = ctx.jobs.start({
      kind: 'robot_direct',
      owner: agent.id,
      label: 'S2 · ' + entityId,
      outputLimitBytes: 256 * 1024,
      run: () => {
        const result = existing.run(focus, owner)
        return {
          cancel: () => existing.cancel('JOB_CANCELLED'),
          done: result.then((s) => ({
            status:
              s.phase === 'completed'
                ? ('completed' as const)
                : s.phase === 'stopped'
                  ? ('killed' as const)
                  : ('failed' as const),
            result: JSON.stringify(s),
          })),
        }
      },
    })
    existing.setJob(jobId)
    if (owner === 'human') {
      const seconds = existing.status().profile.mission?.maxSeconds ?? 90
      void ctx.jobs.wait(jobId, (seconds + 30) * 1000, agent.id).catch(error => ctx.logger.warn(String(error)))
    }
    return existing.status()
  }
  const name = 'robot_direct'
  const description =
    'Load or steer bounded direct control for one simulated robot. input: {action: load|start|steer|stop|status|unload, sceneId, expectedRevision, worldId, expectedGeneration, entityId}. load checks only; profile {planner:"local",program?,policy?,vla?} uses verified {provider,modelId,revision}. Other mutations require the returned controlId. start/steer accepts focus such as move("j1",0.2), home(), grip(0.03), tcp(0,0,0.02), policy(1,0.2,0,0) or vla(1). A human takes priority. Completion is not physical task success.'
  ctx.tools.register(
    compatibleToolInput(
      defineTool({
        name,
        description,
        parameters: { input: { type: 'json', required: true } },
        output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        execute: async (args, exec) =>
          plain(await operate(args.input as unknown as Payload, exec, exec.signal, 'agent')),
      }),
    ),
  )
  ctx.commands.register({
    name,
    description,
    input: { hint: 'JSON: action / target / profile / focus / controlId' },
    handler: async (invocation) => {
      try {
        return {
          kind: 'success',
          text: JSON.stringify(
            await operate(JSON.parse(invocation.rawInput), { agent: invocation.agent }, invocation.signal, 'human'),
          ),
        }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },
  })
  ctx.effect(() => async () => {
    disposed = true
    pending.clear()
    await Promise.all([...loaded.values()].map((c) => c.stop('PLUGIN_DISPOSED')))
    loaded.clear()
  })
  return { read, busy, operate }
}
