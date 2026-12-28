/**
 * 真实 DirectController、原生分块组装和 robot_direct 状态投影。
 * 相机、策略、物理读数与模型回复使用脚本化端口。这里验证时序与隔离，不衡量模型或物理性能。
 */
import { expect, test } from 'bun:test'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { commandRouteResponse, uiCommandFields } from '../../lyapunov-contracts/src/command-privacy.ts'
import type { SimWorlds } from '../../sim-contract/src/index.ts'
import type { ControlSequence } from '../../sim-contract/src/control-sources.ts'
import { DirectController, type DirectPorts } from '../src/direct-control.ts'
import { applyDirectControl } from '../src/direct-plugin.ts'
import { modelDecision } from '../src/direct-model.ts'
import type { ControlProfile, DirectEvent, DirectStatus } from '../src/direct-program.ts'
import { RealtimeStreamRegistry } from '../src/realtime-stream.ts'

const target = { sceneId: 'lab', worldId: 'same-world', entityId: 'g1', expectedGeneration: 7, expectedRevision: 3 }
const policy = { provider: 'test', modelId: 'fixture/walk', revision: 'test-v1' }
const vla = { provider: 'test', modelId: 'fixture/vla', revision: 'test-v2' }
const forward = 'policy(0.4,0.1,0,0)'
const left = 'policy(0.4,0,0.1,0)'
const canary = 'SIMULATED_PRIVATE_BLOCK'
const gate = () => {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { open, wait }
}

function mockPorts(sessionId = 'fixture') {
  let index = 0
  const sent: string[] = []
  const sequences: (ControlSequence | undefined)[] = []
  const sim = {
    listWorlds: async () => [{ ...target, worldGeneration: target.expectedGeneration, status: 'ready',
      appliedSceneRevision: target.expectedRevision }],
    describe: async () => ({ entityId: target.entityId, expectedGeneration: target.expectedGeneration,
      controlledJointNames: ['j1'], joints: [{ name: 'j1', unit: 'rad' }] }),
    observe: async () => ({
      worldId: target.worldId, generation: target.expectedGeneration, sceneRevision: target.expectedRevision,
      stepIndex: index, simTime: index * 0.02, frameId: sessionId + '-frame-' + index,
      entities: [{ entityId: target.entityId, joints: { names: ['j1'], positions: [0] },
        transform: { position: [index / 500, 0, 0.8], quaternion: [0, 0, 0, 1] } }],
    }),
  } as unknown as SimWorlds
  const ports: DirectPorts = {
    sessionId, sim, assertWritable() {}, async checkBinding() {}, async checkSource() {},
    async tcp() { throw Error('unexpected tcp') },
    async runSource(step, signal, sequence) {
      signal.throwIfAborted()
      sent.push(step.op)
      sequences.push(sequence)
      index += 20
      return {
        controls: 20, runId: sessionId + '-run-' + index, segments: sequence?.segments.length,
        ...(sequence?.live ? { visualSamples: 5, visualHolds: 2, visualArrivals: 1 } : {}),
        ...(sequence?.wam ? { predictions: 19 } : {}),
      }
    },
  }
  return { ports, sim, sent, sequences, load: (profile: ControlProfile) =>
    DirectController.load(ports, new RealtimeStreamRegistry(), target, profile, 'human') }
}

function stream(state: DirectStatus) {
  const events = state.events ?? []
  expect(events.length).toBeGreaterThan(0)
  for (const [i, event] of events.entries()) {
    expect(Object.keys(event).sort()).toEqual(['at', 'intent', 'kind', 'layer', 'round', 'seq', 'text'])
    expect(Number.isSafeInteger(event.seq) && event.seq > 0).toBe(true)
    expect(Number.isFinite(event.at) && event.at > 0).toBe(true)
    expect(Number.isSafeInteger(event.intent) && event.intent > 0 && event.intent <= state.intent).toBe(true)
    expect(Number.isSafeInteger(event.round) && event.round >= 0).toBe(true)
    expect(event.text.trim().length).toBeGreaterThan(0)
    if (i) expect(event.seq).toBe(events[i - 1]!.seq + 1)
  }
  const ui = uiCommandFields('robot_direct', state)
  expect(ui?.events).toEqual(events)
  expect(ui?.controlId).toBe(state.controlId)
  expect(ui?.missionProgress).toEqual(state.missionProgress)
  return events
}

const order = (events: DirectEvent[]) => events.map(e => e.layer + '.' + e.kind)
const receipt = (state: DirectStatus) => commandRouteResponse('robot_direct',
  { kind: 'success', text: JSON.stringify(state) }, 'guest')

test('普通模型链按观测、提议、提交、回读分次可见，回读前不记完成', async () => {
  const r = mockPorts(), decision = gate(), allowPlan = gate(), acting = gate(), allowFeedback = gate()
  const source = r.ports.runSource
  r.ports.decide = async s => {
    if (s.decisions > 1) return 'done()'
    decision.open()
    await allowPlan.wait
    return forward
  }
  r.ports.runSource = async (...args) => {
    acting.open()
    await allowFeedback.wait
    return source(...args)
  }
  const c = await r.load({ planner: 'session', policy })
  expect(c.status().events ?? []).toEqual([])
  const running = c.run('请观察后选择动作', 'human')
  await decision.wait
  const first = stream(c.status())
  expect(order(first)).toEqual(['human.goal', 'S2.observe'])
  first[0]!.text = '在外面改动快照'
  allowPlan.open()
  await acting.wait
  const mid = c.status()
  expect(mid.completedCalls).toEqual([])
  expect(order(stream(mid))).toEqual(['human.goal', 'S2.observe', 'S2.plan', 'S0.act'])
  expect(mid.events?.[0]?.text).not.toBe('在外面改动快照')
  allowFeedback.open()
  const done = await running
  expect(done.phase).toBe('completed')
  const events = stream(done)
  expect(order(events)).toEqual(['human.goal', 'S2.observe', 'S2.plan', 'S0.act', 'S0.feedback', 'S2.observe', 'S2.plan', 'S2.stop'])
  expect(events.map(e => e.round)).toEqual([0, 1, 1, 1, 1, 2, 2, 2])
  expect(events[4]!.text).toContain('20')
  expect(events[5]!.text).toContain(String(done.feedback.stepIndex))
  expect(receipt(done).ui?.events).toEqual(done.events)
  expect(JSON.parse(receipt(done).text)).toEqual({ phase: 'completed', step: 1 })
})

test('独立 VLA 与 S0 顺序分流，未启用的 S1 和 WAM 不产生伪造回执', async () => {
  const r = mockPorts()
  const c = await r.load({ planner: 'local', policy, vla, program: 'vla(0.4)\n' + forward })
  const done = await c.run('运行程序', 'human')
  expect(r.sent).toEqual(['vla', 'policy'])
  expect(done.phase).toBe('completed')
  const records = stream(done)
  expect(order(records.filter(e => e.kind === 'act' || e.kind === 'feedback')))
    .toEqual(['VLA.act', 'VLA.feedback', 'S0.act', 'S0.feedback'])
  expect(records.some(e => ['S1', 'WAM'].includes(e.layer))).toBe(false)
  expect(records.every(e => e.round === 0)).toBe(true)
})

test('分段策略保持一次执行，S1 视觉采样、WAM 预测和 S0 实测只在各自回执后投影', async () => {
  const r = mockPorts()
  const c = await r.load({
    planner: 'local', policy, program: forward + '\n' + left,
    supervisor: { source: 'builtin', preset: 'feedback', focus: '' },
    live: { camera: 'front', color: 'green', targetArea: 0.23, interval: 4 },
    wam: { source: 'builtin', preset: 'kinematic' },
  })
  const done = await c.run('运行程序', 'human')
  expect(done.phase).toBe('completed')
  expect(r.sent).toEqual(['policy'])
  expect(r.sequences[0]?.segments).toHaveLength(2)
  const records = stream(done)
  expect(order(records.filter(e => e.kind === 'act' || e.kind === 'feedback')))
    .toEqual(['S0.act', 'S1.feedback', 'WAM.feedback', 'S0.feedback'])
  expect(records.find(e => e.layer === 'S1')?.text).toMatch(/5.*2.*1/)
  expect(records.find(e => e.layer === 'WAM')?.text).toContain('19')
  expect(receipt(done).ui?.sourceResult).toMatchObject({ controls: 20, predictions: 19, visualSamples: 5 })
})

test('任务模式跨过普通决策轮数限制，按实际帧跟踪进度并保留来源', async () => {
  const r = mockPorts()
  r.ports.route = 'fixture/session'
  r.ports.decide = async s => s.decisions <= 10 ? forward : 'done()'
  const mission = { maxRounds: 12, maxSeconds: 90 }
  const c = await r.load({ planner: 'session', policy, mission })
  const done = await c.run('持续巡视走廊，根据观察继续或结束', 'human')
  expect(done).toMatchObject({ phase: 'completed', step: 10, decisions: 11, intentSource: 'model',
    missionProgress: { firstStep: 0, lastStep: 200, completed: 10, stalled: 0 } })
  const records = stream(done)
  expect(records.filter(e => e.layer === 'S0' && e.kind === 'feedback').map(e => e.round)).toEqual([1,2,3,4,5,6,7,8,9,10])
  expect(records.at(-1)).toMatchObject({ round: 11, layer: 'S2', kind: 'stop' })
  expect(receipt(done).ui).toMatchObject({ route: 'fixture/session', intentSource: 'model', profile: { mission },
    missionProgress: done.missionProgress })
})

test('人工改令撤销旧推理，停止后迟到回复不能写回执行流', async () => {
  const r = mockPorts(), entered = gate(), release = gate(), cancelled: AbortSignal[] = []
  r.ports.decide = async (_state, signal) => {
    cancelled.push(signal)
    entered.open()
    await release.wait
    return left
  }
  const c = await r.load({ planner: 'session', policy })
  const pending = c.run('观察旧目的地', 'human')
  await entered.wait
  const old = c.status()
  await expect(c.steer('移动到另一个位置', 'agent')).rejects.toThrow('DIRECT_HUMAN_PRIORITY')
  await c.steer(forward, 'human')
  const done = await pending
  const events = stream(done)
  expect(cancelled[0]?.aborted).toBe(true)
  expect(done.intent).toBe(old.intent + 1)
  expect(events.filter(e => e.intent === old.intent).some(e => e.kind === 'act')).toBe(false)
  expect(events.find(e => e.intent === done.intent)).toMatchObject({ kind: 'goal', layer: 'human' })
  expect(r.sent).toEqual(['policy'])
  const second = gate()
  r.ports.decide = async () => { second.open(); await release.wait; return left }
  const run = c.run('观察新的目的地', 'human')
  await second.wait
  const stopped = await c.stop('USER_STOP')
  expect((await run).phase).toBe('stopped')
  const after = stream(stopped)
  expect(order(after.filter(e => e.intent === stopped.intent))).toEqual(['human.goal','S2.observe','human.stop','S2.stop'])
  expect(after.at(-1)!.seq).toBeGreaterThan(events.at(-1)!.seq)
  release.open()
  await Promise.resolve()
  expect(c.status().events).toEqual(after)
  expect(r.sent).toEqual(['policy'])
})

test('真实分块组装只提交可执行文本，不将模拟的私有推理块或模型注释推入浏览器', async () => {
  const r = mockPorts(), profile: ControlProfile = { planner: 'session', policy }
  let requests = 0
  // 仅模拟 llm.stream 的分块，modelDecision 和 BlockAssembler 均为原版。
  const ctx = { get: () => ({
    async *stream() {
      const text = ++requests === 1 ? forward : 'done()'
      yield { type: 'reasoning-delta', index: 0, text: canary }
      yield { type: 'text-delta', index: 1, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }) } as unknown as Context
  const agent = { session: { id: 'fixture' }, model: { current: () => ({ provider: 'fake', model: 'scripted' }) } }
  Object.assign(r.ports, await modelDecision(ctx, agent as unknown as NonNullable<ToolExecution['agent']>,
    r.sim, profile, new AbortController().signal))
  const c = await r.load(profile)
  const first = await c.run('观察下一步需要的动作', 'human')
  expect(first.phase).toBe('completed')
  expect(requests).toBe(2)
  expect(first.route).toBe('fake/scripted')
  expect(JSON.stringify(first)).not.toContain(canary)
  expect(JSON.stringify(receipt(first))).not.toContain(canary)
  r.ports.decide = async () => forward + '\n# ' + canary
  const invalid = await c.run('观察新的动作', 'human')
  expect(invalid.phase).toBe('failed')
  expect(stream(invalid).at(-1)?.kind).toBe('error')
  expect(JSON.stringify(receipt(invalid))).not.toContain(canary)
  expect(r.sent).toEqual(['policy'])
})

test('控制窗口尚未结束时能轮询多层进度，重复进度与结束后回调均不再写入', async () => {
  const r = mockPorts(), start = gate(), finish = gate()
  type Report = NonNullable<Parameters<DirectPorts['runSource']>[3]>
  let report!: Report
  const source = r.ports.runSource
  r.ports.runSource = async (step, signal, seq, progress) => {
    if (!progress) throw Error('缺少控制回执入口')
    report = progress
    start.open()
    await finish.wait
    return source(step, signal, seq)
  }
  const c = await r.load({ planner: 'local', policy, live: { camera: 'head', color: 'red', interval: 4, targetArea: 0.25 },
    wam: { source: 'builtin', preset: 'kinematic' } })
  const run = c.run(forward, 'human')
  await start.wait
  report({ controls: 8, stepIndex: 8, visualSamples: 2, visualHolds: 1, predictions: 7 })
  const snapshot = c.status()
  expect(snapshot.phase).toBe('running')
  expect(snapshot.sourceResult).toBeUndefined()
  expect(order(stream(snapshot)).slice(-3)).toEqual(['S0.feedback', 'S1.feedback', 'WAM.feedback'])
  report({ controls: 8, stepIndex: 8, predictions: 99 })
  report({ controls: NaN, stepIndex: 10 })
  report({ controls: 10, stepIndex: 6 })
  expect(c.status().events).toEqual(snapshot.events)
  finish.open()
  const done = await run
  expect(done.phase).toBe('completed')
  expect(done.sourceResult?.controls).toBe(20)
  report({ controls: 21, stepIndex: 21, predictions: 20 })
  expect(c.status().events).toEqual(done.events)
})

test('预取只能报告观察与未完成动作，前段回执前不能出现第二轮的执行或完成', async () => {
  const r = mockPorts(), prefetched = gate(), release = gate()
  const source = r.ports.runSource
  r.ports.runSource = async (...args) => {
    const result = await source(...args)
    if (r.sent.length === 1) await release.wait
    return result
  }
  r.ports.decide = async s => {
    if (s.decisions === 1) return 'policy(1,0.2,0,0)'
    if (s.decisions === 2) {
      prefetched.open()
      return 'policy(1,0,0,0.25)'
    }
    return 'done()'
  }
  const c = await r.load({ planner: 'session', policy })
  const run = c.run('请观察图像，先前进1秒，再左转1秒。', 'human')
  await prefetched.wait
  const preview = c.status()
  expect(receipt(preview).ui?.pendingCall).toBe('policy(1,0.2,0,0)')
  expect(stream(preview).at(-1)).toMatchObject({ layer: 'S2', kind: 'observe', round: 2 })
  expect(preview.events!.filter(e => e.kind === 'feedback')).toEqual([])
  expect(preview.events!.filter(e => e.kind === 'act')).toHaveLength(1)
  release.open()
  const done = await run
  expect(done.phase).toBe('completed')
  const events = stream(done)
  const feedback = events.find(e => e.kind === 'feedback' && e.round === 1)
  const next = events.find(e => e.kind === 'act' && e.round === 2)
  expect(feedback).toBeDefined()
  expect(next!.seq).toBeGreaterThan(feedback!.seq)
  expect(receipt(done).ui?.pendingCall).toBeUndefined()
})

test('同一世界及机器人编号也必须按原生会话和代次隔离，关闭旧控制器不能覆盖新流', async () => {
  // 真实 register/read/operate 路由，仅模拟 Cordis 服务、作业执行器与状态。
  const a = mockPorts('alice'), b = mockPorts('bob')
  const jobs: Promise<unknown>[] = []
  const disposals = new Map<string, Array<() => Promise<void>>>()
  const who = (id: string) => {
    const effects: Array<() => Promise<void>> = []
    disposals.set(id, effects)
    return { agent: { id, session: { header: { id } }, ctx: {
      fiber: { uid: id }, effect(callback: () => () => Promise<void>) { effects.push(callback()) },
    } } } as unknown as Partial<ToolExecution>
  }
  const simulated = new Map([['alice', a.sim], ['bob', b.sim]])
  const services: Record<string, unknown> = {
    sim: { forSession: (id: string) => simulated.get(id) },
    scene: { forSession: () => ({ scene: { snapshot: async () => ({
      revision: target.expectedRevision, entities: [{ entityId: target.entityId }],
    }) } }) },
    policyControl: {
      busy: () => false, check: async () => undefined,
      execute: async (agent: { id: string }) => ({ runId: 'receipt-' + agent.id, controls: 20 }),
    },
  }
  const ctx = {
    get: (name: string) => services[name],
    reflect: { provide() {} }, tools: { register() {} }, commands: { register() {} }, effect() {},
    jobs: {
      start(job: { run(): { done: Promise<unknown> } }) { jobs.push(job.run().done); return 'job-' + jobs.length },
      wait: async () => undefined,
    },
  } as unknown as Context
  const api = applyDirectControl(ctx, new RealtimeStreamRegistry(), async () => ({ status: 'completed' }))
  const alice = who('alice'), bob = who('bob')
  const signal = new AbortController().signal
  const profile = { planner: 'local' as const, policy }
  const load = async (parent: Partial<ToolExecution>) =>
    await api.operate({ ...target, action: 'load', profile }, parent, signal, 'human') as DirectStatus
  const first = await load(alice)
  expect(api.read('bob', target)).toBeNull()
  const second = await load(bob)
  expect(first.controlId).not.toBe(second.controlId)
  await expect(api.operate({ ...target, action: 'start', controlId: first.controlId, focus: forward }, bob, signal, 'human'))
    .rejects.toThrow('DIRECT_CONTROL_STALE')
  expect(jobs).toHaveLength(0)
  await api.operate({ ...target, action: 'start', controlId: first.controlId, focus: forward }, alice, signal, 'human')
  await Promise.all(jobs)
  const done = api.read('alice', target) as DirectStatus
  expect(done.lastPolicyRun).toBe('receipt-alice')
  expect(stream(done).at(-1)?.kind).toBe('stop')
  expect(api.read('bob', target)).toEqual(second)
  expect(api.read('alice', { ...target, expectedGeneration: 8 })).toBeNull()
  expect(api.read('alice', { ...target, expectedRevision: 4 })).toBeNull()
  const reloaded = await load(alice)
  await disposals.get('alice')![0]!()
  expect(api.read('alice', target)).toEqual(reloaded)
  expect(reloaded.controlId).not.toBe(first.controlId)
  expect(reloaded.events ?? []).toHaveLength(0)
  await disposals.get('alice')![1]!()
  expect(api.read('alice', target)).toBeNull()
  expect(api.read('bob', target)).toEqual(second)
  await disposals.get('bob')![0]!()
})

test('未绑定视觉反馈和预测器时，夹带的采样与预测指标不能显示成 S1 或 WAM 的工作成果', async () => {
  for (const profile of [{ planner: 'local', policy }, { planner: 'local', vla }] as const) {
    const r = mockPorts()
    r.ports.runSource = async (_step, _signal, _sequence, progress) => {
      progress?.({ controls: 1, stepIndex: 1, predictions: 9, visualSamples: 8 })
      return { controls: 2, runId: 'fixture-run', predictions: 19, visualSamples: 17, visualHolds: 2 }
    }
    const c = await r.load(profile)
    const done = await c.run('policy' in profile ? forward : 'vla(0.4)', 'human')
    expect(done.phase).toBe('completed')
    const layer = 'policy' in profile ? 'S0' : 'VLA'
    expect(stream(done).filter(e => e.kind === 'feedback').map(e => e.layer)).toEqual([layer, layer])
    expect(receipt(done).ui?.sourceResult).toEqual({ controls: 2, runId: 'fixture-run' })
  }
})

test('供应商原始异常不能绕过事件层经 lastError 或 history 暴露给界面', async () => {
  const r = mockPorts()
  r.ports.decide = async () => { throw Error('Provider debug ' + canary) }
  const c = await r.load({ planner: 'session', policy })
  const done = await c.run('观察后给出下一步动作', 'human')
  expect(done.phase).toBe('failed')
  expect(stream(done).at(-1)?.kind).toBe('error')
  expect(JSON.stringify(receipt(done))).not.toContain(canary)
  expect(r.sent).toHaveLength(0)
})
