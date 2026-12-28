import { expect, test } from 'bun:test'
import type { Frame, SimWorlds } from '../../sim-contract/src/index.ts'
import { DirectController, type DirectPorts } from '../src/direct-control.ts'
import type { ControlProfile, DirectStatus } from '../src/direct-program.ts'
import { RealtimeStreamRegistry } from '../src/realtime-stream.ts'

const goal = '请观察图像，先前进1秒，再左转1秒。'
const forward = 'policy(1,0.2,0,0)'
const left = 'policy(1,0,0,0.25)'
const policy = { provider: 'github', modelId: 'lab/test', revision: 'r1' }
const target = { sceneId: 'scene', worldId: 'world', expectedGeneration: 2, expectedRevision: 3, entityId: 'robot' }

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

// 人工控制 S0 窗口完成和模型答复的先后顺序，不依赖机器负载或固定 sleep。
async function rig(profile: ControlProfile = { planner: 'session', policy }) {
  const plan = gate(), first = gate(), entered = gate(), ack = gate()
  const seen: DirectStatus[] = [], sent: number[][] = [], signals: AbortSignal[] = []
  const sequences: number[] = []
  const options = { failMotion: false, termination: '', proposal: left, invalidModel: false, revision: 3, invalidSource: false }
  let index = 0
  const sim = {
    describe: async () => ({
      entityId: 'robot', expectedGeneration: 2, controlledJointNames: ['leg'],
      joints: [{ name: 'leg', unit: 'rad', range: [-1, 1] }],
    }),
    observe: async () => ({
      worldId: 'world', generation: 2, sceneRevision: options.revision, stepIndex: index, simTime: index * 0.02,
      frameId: 'frame-' + index, entities: [{ entityId: 'robot', joints: { names: ['leg'], positions: [index / 1000] } }],
    }),
  } as unknown as SimWorlds
  const ports: DirectPorts = {
    sessionId: 'session', sim, assertWritable() {}, async checkBinding() {}, async tcp() {},
    assertRoute() { if (options.invalidModel) throw Error('DIRECT_MODEL_CHANGED') },
    async checkSource() { if (options.invalidSource) throw Error('DIRECT_SOURCE_MISMATCH') },
    async decide(s, signal) {
      seen.push(s)
      signals.push(signal)
      if (seen.length === 1) return forward
      if (seen.length === 2) {
        plan.open()
        await ack.wait // 模拟忽略取消且很晚才交付结果的推理服务
        return options.proposal
      }
      return 'done()'
    },
    async runSource(step, signal, sequence) {
      if (step.op !== 'policy') throw Error('unexpected source')
      sequences.push(sequence?.segments.length ?? 1)
      if (sequence) sent.push(...sequence.segments.map(m => [m.vx, m.vy, m.yaw]))
      else sent.push(step.command)
      index++
      if (sent.length === 1) {
        entered.open()
        await Promise.race([first.wait, new Promise<void>(resolve => {
          signal.addEventListener('abort', () => resolve(), { once: true })
        })])
        signal.throwIfAborted()
        if (options.failMotion) throw Error('MOTION_FAILED')
      }
      index++
      return { runId: String(index), controls: 1, segments: sequence?.segments.length, termination: options.termination }
    },
  }
  const controller = await DirectController.load(ports, new RealtimeStreamRegistry(), target, profile, 'human')
  return { sim, controller, seen, sent, plan, first, entered, ack, options, signals, sequences }
}

test('下一段模型请求与当前运动重叠，先行答复不能提前执行或伪报完成', async () => {
  const r = await rig()
  const result = r.controller.run(goal, 'human')
  await r.plan.wait
  expect(r.controller.status()).toMatchObject({ pendingCall: forward, intentSource: 'model', current: 'policy', step: 1 })
  expect(r.seen[1]).toMatchObject({ pendingCall: forward, completedCalls: [], feedback: { stepIndex: 1 } })
  r.ack.open()
  await Promise.resolve()
  expect(r.sent).toEqual([[0.2, 0, 0]])
  r.first.open()
  const done = await result
  expect(done).toMatchObject({ phase: 'completed', decisions: 3, step: 2, completedCalls: [forward, left] })
  expect(done.pendingCall).toBeUndefined()
  expect(r.sent).toEqual([[0.2, 0, 0], [0, 0, 0.25]])
  expect(r.seen[2]).toMatchObject({ completedCalls: [forward, left], feedback: { stepIndex: 4 } })
})

test('改令取消在途动作和晚到预取，按人工新意图执行一次', async () => {
  const r = await rig()
  const result = r.controller.run(goal, 'human')
  await r.plan.wait
  await expect(r.controller.steer('后退1秒', 'agent')).rejects.toThrow('DIRECT_HUMAN_PRIORITY')
  const status = await r.controller.steer('改为后退1秒', 'human')
  expect(status.intentSource).toBe('local-gait')
  expect(status.pendingCall).toBeUndefined()
  expect(r.signals[1]?.aborted).toBe(true)
  expect(await result).toMatchObject({ phase: 'completed', completedCalls: [], intent: 2 })
  r.ack.open()
  await Promise.resolve()
  expect(r.sent).toEqual([[0.2, 0, 0], [-0.2, 0, 0]])
})

test('停止或无效人工改令同步中断，不等待慢模型', async () => {
  for (const focus of ['立即停止', '前进50秒']) {
    const r = await rig()
    const result = r.controller.run(goal, 'human')
    await r.plan.wait
    if (focus === '立即停止') await r.controller.steer(focus, 'human')
    else await expect(r.controller.steer(focus, 'human')).rejects.toThrow('DIRECT_GAIT_LIMIT')
    expect(await result).toMatchObject({ phase: 'stopped', step: 1 })
    expect(r.signals[1]?.aborted).toBe(true)
    r.ack.open()
    expect(r.sent.length).toBe(1)
  }
})

test('策略失败或任务终结时丢弃在途预取', async () => {
  for (const kind of ['timeout', 'check_success', 'failed']) {
    const r = await rig()
    const result = r.controller.run(goal, 'human')
    await r.plan.wait
    r.options.termination = kind
    r.options.failMotion = kind === 'failed'
    r.first.open()
    expect((await result).phase).toBe(kind === 'check_success' ? 'completed' : 'failed')
    expect(r.signals[1]?.aborted).toBe(true)
    r.ack.open()
    expect(r.sent).toHaveLength(1)
  }
})

test('异步提议交付后仍复查模型、权重和同世界帧', async () => {
  for (const kind of ['model', 'source', 'world']) {
    const r = await rig()
    const result = r.controller.run(goal, 'human')
    await r.plan.wait
    r.ack.open()
    if (kind === 'model') r.options.invalidModel = true
    if (kind === 'source') r.options.invalidSource = true
    if (kind === 'world') r.options.revision++
    r.first.open()
    expect((await result).lastError).toBe(kind === 'model' ? 'DIRECT_MODEL_CHANGED'
      : kind === 'source' ? 'DIRECT_SOURCE_MISMATCH' : 'DIRECT_STALE_FRAME')
    expect(r.sent).toHaveLength(1)
  }
})

test('拒绝异步模型重放、错轴、超时长、混入无关指令和提前完成', async () => {
  for (const code of [forward, 'policy(1,0,0,-0.25)', 'policy(2,0,0,0.25)', 'home()', left + '\nhome()', 'done()']) {
    const r = await rig()
    r.options.proposal = code
    const result = r.controller.run(goal, 'human')
    await r.plan.wait
    r.ack.open()
    r.first.open()
    expect((await result).phase).toBe('failed')
    expect(r.sent).toHaveLength(1)
  }
})

test('单动作和依赖视觉条件的下一步仍等真实完成后再推理', async () => {
  for (const focus of ['请观察图像，只前进1秒。', '请前进1秒，如果看到标靶再左转1秒。']) {
    const r = await rig()
    r.options.proposal = 'done()'
    const result = r.controller.run(focus, 'human')
    await r.entered.wait
    expect(r.controller.status().pendingCall).toBeUndefined()
    r.first.open()
    await r.plan.wait
    expect(r.seen[1]?.completedCalls).toEqual([forward])
    r.ack.open()
    expect((await result).phase).toBe('completed')
  }
})

test('已绑定的人类明确多段命令用本地编译，混合 VLA 和代理不走人工快速入口', async () => {
  const r = await rig()
  r.first.open()
  const done = await r.controller.run('先前进1秒，再左转1秒', 'human')
  expect(done).toMatchObject({ phase: 'completed', decisions: 0, intentSource: 'local-gait' })
  expect(r.sent).toEqual([[0.2, 0, 0], [0, 0, 0.25]])
  expect(r.sequences).toEqual([2])
  expect(r.controller.validateStart('先前进1秒，再左转1秒', 'agent')).toBeUndefined()
  const mixed = await rig({ planner: 'session', policy, vla: policy })
  expect(mixed.controller.validateStart('先前进1秒，再左转1秒', 'human')).toBeUndefined()
})

test('订阅丢弃旧画面，真实推进一拍才发起预取，改令释放订阅', async () => {
  for (const redirected of [false, true]) {
    const r = await rig()
    let notify!: (frame: Frame) => void
    let listeners = 0
    const frame = (stepIndex: number) => ({ worldId: 'world', generation: 2, sceneRevision: 3, stepIndex }) as Frame
    r.sim.subscribeFrames = (_world, listener) => {
      listeners++
      notify = listener
      listener(frame(0))
      return () => { listeners-- }
    }
    const result = r.controller.run(goal, 'human')
    await r.entered.wait
    expect(listeners).toBe(1)
    expect(r.seen.length).toBe(1)
    if (redirected) {
      await r.controller.steer('右转1秒', 'human')
      expect((await result).phase).toBe('completed')
      expect(r.sent.at(-1)).toEqual([0, 0, -0.25])
      expect(r.seen.length).toBe(1)
    } else {
      notify(frame(1))
      await r.plan.wait
      expect(r.seen[1]?.feedback.stepIndex).toBe(1)
      r.ack.open()
      r.first.open()
      expect((await result).phase).toBe('completed')
    }
    expect(listeners).toBe(0)
  }
})

test('不把否定运动交给模型，改跟其他物体时须先停止并重新绑定', async () => {
  const r = await rig({ planner: 'session', policy,
    live: { query: '箱子', color: 'red', camera: '@body', interval: 5, targetArea: 0.12 } })
  for (const focus of ['不要前进', '别往左转', '不许再移动', "Don't turn right", 'do not walk forward'])
    expect(() => r.controller.validateStart(focus)).toThrow('DIRECT_NEGATED_GAIT')
  for (const focus of ['换目标跟踪其他箱子', '改为追踪水杯', '改成跟随水壶','change target to a chair'])
    expect(() => r.controller.validateStart(focus)).toThrow('DIRECT_TARGET_RESELECT')
  expect(r.seen).toHaveLength(0)
  expect(r.sent).toHaveLength(0)
  const result = r.controller.run('前进1秒', 'human')
  await r.entered.wait
  await expect(r.controller.steer('改为跟随杯子', 'human')).rejects.toThrow('DIRECT_TARGET_RESELECT')
  expect(await result).toMatchObject({ phase: 'stopped', stopReason: 'INVALID_OVERRIDE' })
  expect(r.sent).toHaveLength(1)
  expect(r.seen).toHaveLength(0)
})
