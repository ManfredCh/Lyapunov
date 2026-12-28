import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import AttachmentLocal from '@deepseek-ai/dsh-attachment-local'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  MockAdapter,
  textResponse,
} from '../../../.upstream/deepseek-harness-0.4.0-rc.1/packages/core/agent-loop/tests/mock-adapter.ts'
import type { SimAction, SimWorlds, StopSelection } from '../../sim-contract/src/index.ts'
import { compileCanvas, newCanvasNode } from '../src/canvas-compiler.ts'
import { DirectController, type DirectPorts } from '../src/direct-control.ts'
import {
  compileProgram,
  localProgram,
  resolvePose,
  type ControlProfile,
  stopIntent,
  type DirectStatus,
} from '../src/direct-program.ts'
import { checkWalkingCall, compileDraft, exactWalkingCall, orderedWalkingCalls, requestedDirections } from '../src/direct-draft.ts'
import { captureFrame, gaitRequest, modelDecision, modelObservation, modelInstructions } from '../src/direct-model.ts'
import { RealtimeStreamRegistry, stepBoundedJerkOtg } from '../src/realtime-stream.ts'

const target = { sceneId: 'scene', worldId: 'world', entityId: 'robot', expectedGeneration: 2, expectedRevision: 3 }
const policy = { provider: 'github', modelId: 'lab/test', revision: 'r1' }
const vla = { provider: 'huggingface', modelId: 'lab/vla', revision: 'r2' }
const sleep = (n: number) => new Promise<void>((ok) => setTimeout(ok, n))
const eventually = async (fn: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (fn()) return
    await sleep(4)
  }
  throw Error('control did not reach the expected state')
}
function fixture() {
  let step = 0,
    q = 0,
    lock = false,
    revision = 3,
    stops = 0
  const actions: SimAction[] = [],
    sources: string[] = []
  const listeners = new Set<(sel: StopSelection) => void>()
  const sim = {
    listWorlds: async () => [
      {
        worldId: 'world',
        sceneId: 'scene',
        worldGeneration: 2,
        status: 'running',
        clock: 'manual',
        appliedSceneRevision: revision,
        timestepS: 0.004,
      },
    ],
    describe: async () => ({
      entityId: 'robot',
      expectedGeneration: 2,
      controlledJointNames: ['j1'],
      joints: [{ name: 'j1', unit: 'rad', range: [-1, 1] }],
    }),
    observe: async () => ({
      worldId: 'world',
      generation: 2,
      sceneRevision: revision,
      stepIndex: step,
      simTime: step * 0.004,
      frameId: 'frame-' + step,
      entities: [{ entityId: 'robot', joints: { names: ['j1'], positions: [q], velocities: [0] } }],
    }),
    execute: async (_: string, a: SimAction, signal: AbortSignal) => {
      await sleep(1)
      signal.throwIfAborted()
      if (a.kind !== 'control') throw Error('unexpected action')
      actions.push(a)
      step += a.stepCount
      q = a.positions[0]!
      return { actionId: a.actionId, status: 'completed' }
    },
    stop: async () => {
      stops++
      return { stopped: true, receipts: [], stepIndex: step }
    },
    subscribeStops: (_: string, fn: (sel: StopSelection) => void) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    capture: async (_: string, options: { outputDir: string }) => {
      const path = join(options.outputDir, 'test.png')
      await writeFile(
        path,
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAGCAIAAABxZ0isAAAAY0lEQVR42g3JoREAMQgAQSwSbBwTG8UMFkMLmOu/kP+1KyKo4MIRrvCEEloQMdRw4xjXeEYZbX8EGnhwghu8oIKOPxJNPDnJTV5SSecfgw4+nOEOb6ih549FF1/Ocpe31NLLB/VHHsGuXpwoAAAAAElFTkSuQmCC',
          'base64',
        ),
      )
      return {
        worldId: 'world',
        generation: 2,
        sceneRevision: revision,
        rgb: { uri: pathToFileURL(path).href, mimeType: 'image/png' },
      }
    },
  } as unknown as SimWorlds
  const ports: DirectPorts = {
    sessionId: 'session',
    sim,
    assertWritable() {
      if (lock) throw Error('READ_ONLY')
    },
    async checkBinding() {
      if (revision !== 3) throw Error('STALE')
    },
    async checkSource(kind) {
      sources.push('check:' + kind)
    },
    async runSource(primitive, signal) {
      signal.throwIfAborted()
      sources.push(primitive.op)
      step++
      return { runId: 'id-' + step, controls: 1 }
    },
    async tcp() {
      sources.push('tcp')
      step++
    },
  }
  const stream = new RealtimeStreamRegistry()
  return {
    ports,
    stream,
    sim,
    actions,
    sources,
    listeners,
    getQ: () => q,
    stops: () => stops,
    stale: () => {
      revision++
    },
    lock: () => {
      lock = true
    },
    load: (profile: ControlProfile = { planner: 'local' }) =>
      DirectController.load(ports, stream, target, profile, 'human'),
  }
}

test('只读加载，常用中文命令、单位、范围和受限动作代码', async () => {
  const f = fixture(),
    c = await f.load()
  const s = c.status()
  expect(f.actions).toHaveLength(0)
  expect(localProgram('第一关节转到 -12 度', s)).toContain('move("j1",')
  expect(localProgram('第一关节转到 15 度，然后回到起点', s)).toEndWith('\nhome()')
  expect(localProgram('夹爪张开 2 厘米', s)).toBe('grip(0.02)')
  expect(localProgram('末端向上2厘米', s)).toBe('tcp(0,0,0.02)')
  expect(() => localProgram('j1转到 10 厘米', s)).toThrow('DIRECT_UNIT_MISMATCH')
  expect(() => compileProgram('process.exit()', s)).toThrow()
  expect(() => compileProgram('move("j1",2)', s)).toThrow('DIRECT_OUT_OF_RANGE')
  expect(() => compileProgram('repeat(8)\nrepeat(2)\nend\nend', s)).toThrow()
  expect(() => compileProgram('policy(2,0,0,0)', s)).toThrow('DIRECT_POLICY_NOT_BOUND')
  expect(() => compileProgram('vla(1)', s)).toThrow('DIRECT_VLA_NOT_BOUND')
  expect(() => compileProgram('grip(0.2)', s)).toThrow('DIRECT_GRIPPER_UNAVAILABLE')
  expect(() => resolvePose({ op: 'shift', joint: 'j1', value: 1.1 }, s, s.feedback)).toThrow('DIRECT_OUT_OF_RANGE')
  const result = await c.run('repeat(2)\nshift("j1", 0.15)\nend\ncheck("j1",0.3,0.025)', 'human')
  expect(result.phase).toBe('completed')
  expect(result.step).toBe(3)
  expect(result.feedback.stepIndex).toBe(f.actions.length * 5)
  expect(f.getQ()).toBeCloseTo(0.3, 1)
  expect(f.listeners.size).toBe(0)
})

test('人类优先，运动中改目标清空旧队列，未丢失当前速度和反馈', async () => {
  const f = fixture(),
    c = await f.load()
  const run = c.run('摆动 3 次', 'human')
  await eventually(() => f.actions.length >= 7)
  await expect(c.steer('home()', 'agent')).rejects.toThrow('DIRECT_HUMAN_PRIORITY')
  const s = await c.steer('第一关节转到 -12 度', 'human')
  expect(s.intent).toBe(2)
  const done = await run
  expect(done.phase).toBe('completed')
  expect(done.redirectMs).toBeDefined()
  expect(done.feedback.positions[0]).toBeCloseTo(-Math.PI / 15, 1)
  expect(done.feedback.stepIndex).toBeGreaterThan(0)
  expect(done.history.filter((line) => line.startsWith('S0'))).toHaveLength(1)
  expect(f.stops()).toBe(0)
})

test('S2 每步重新观察，显式绑定后顺序执行 VLA、Policy 和普通控制', async () => {
  const f = fixture(),
    seen: number[] = []
  f.ports.decide = async (s) => {
    seen.push(s.feedback.stepIndex)
    return ['vla(0.1)', 'policy(0.2,0.1,0,0)', 'move("j1",0.1)', 'done()'][s.decisions - 1]!
  }
  const c = await f.load({ planner: 'session', vla, policy })
  const done = await c.run('完成一个组合动作', 'human')
  expect(done.phase).toBe('completed')
  expect(f.sources).toEqual(['check:policy', 'check:vla', 'vla', 'policy'])
  expect(seen.slice(0, 3)).toEqual([0, 1, 2])
  expect(seen[3]!).toBeGreaterThan(2)
  expect(done.step).toBe(3)
  expect(done.decisions).toBe(4)
  expect(done.lastPolicyRun).toBe('id-2')
})

test('会话模型只能看到已绑定的控制入口；官方 VLA 不提供关节调用', () => {
  const onlyVla = modelInstructions({ joints: [], gripper: false, profile: { planner: 'session', vla } })
  expect(onlyVla).toContain('vla(seconds)')
  for (const op of ['policy(', 'move(', 'shift(', 'pose(', 'tcp(', 'home(', 'grip(']) expect(onlyVla).not.toContain(op)
  const robot = modelInstructions({
    joints: [{ name: 'hip', unit: 'rad' }],
    gripper: false,
    profile: { planner: 'session', policy },
  })
  expect(robot).toContain('policy(')
  expect(robot).not.toContain('vla(')
  expect(robot).toContain('move(')
  expect(robot).not.toContain('grip(')
})

test('S2 只接收当前目标已完成的动作、实际误差与最近策略回读', async () => {
  const f = fixture()
  const frames: ReturnType<typeof modelObservation>[] = []
  f.ports.decide = async (s) => {
    frames.push(modelObservation(s))
    return ['move("j1",0.17)', 'policy(0.1,0,0,0)', 'done()'][frames.length - 1]!
  }
  const c = await f.load({ planner: 'session', policy })
  const done = await c.run('S0 · 我写的文字不是动作回执', 'human')
  expect(done.phase).toBe('completed')
  expect(frames[0]!.completedCalls).toEqual([])
  expect(frames[1]!.completedCalls).toEqual(['move("j1",0.17)'])
  expect(frames[1]!.lastMotion).toBe('settled')
  expect(frames[1]!.joints[0]!.target).toBe(0.17)
  expect(frames[1]!.joints[0]!.absError).toBeLessThanOrEqual(0.015)
  expect(frames[2]!.lastMotion).toBeUndefined()
  expect(frames[2]!.lastSource?.controls).toBe(1)
  expect(frames[2]!.completedCalls).toEqual(['move("j1",0.17)', 'policy(0.1,0,0,0)'])
  f.ports.decide = async (s) => {
    expect(modelObservation(s).completedCalls).toEqual([])
    expect(s.sourceResult).toBeUndefined()
    return 'done()'
  }
  expect((await c.run('换一个目标', 'human')).phase).toBe('completed')
})

test('模型连续重复同一相对位移，第二次在提交前阻断；人工程序仍能显式重复', async () => {
  const f = fixture()
  f.ports.decide = async (s) => (s.decisions === 1 ? 'shift("j1",0.12)' : 'shift("j1", 0.120)')
  const c = await f.load({ planner: 'session' })
  const failed = await c.run('调整底座', 'human')
  expect(failed).toMatchObject({ phase: 'failed', step: 1, lastError: 'DIRECT_REPEATED_DELTA' })
  expect(failed.completedCalls).toEqual(['shift("j1",0.12)'])
  const done = await c.run('repeat(2)\nshift("j1",0.12)\nend', 'human')
  expect(done.phase).toBe('completed')
  expect(done.step).toBe(2)
  expect(done.feedback.positions[0]).toBeGreaterThan(0.3)
})

test('会话模型不能重复提交已经完成的同一行走窗口，数值等价写法也会拦截', async () => {
  const f = fixture()
  f.ports.decide = async (s) => s.decisions === 1 ? 'policy(2, 0.20, 0, 0)' : 'policy(2.0,0.2,0,0)'
  const c = await f.load({ planner: 'session', policy })
  const failed = await c.run('只走一次', 'human')
  expect(failed).toMatchObject({ phase: 'failed', step: 1, lastError: 'DIRECT_REPEATED_POLICY' })
  expect(failed.completedCalls).toEqual(['policy(2, 0.20, 0, 0)'])
  expect(f.sources.filter((k) => k === 'policy')).toHaveLength(1)
  const explicit = await c.run('repeat(2)\npolicy(2,0.2,0,0)\nend', 'human')
  expect(explicit).toMatchObject({ phase: 'completed', step: 2 })
  expect(f.sources.filter((k) => k === 'policy')).toHaveLength(3)
})

test('不同方向、停稳窗口及新的用户目标继续可用', async () => {
  const f = fixture()
  f.ports.decide = async (s) =>
    ['policy(1,0.2,0,0)', 'policy(1,0,0,0.2)', 'policy(1,0,0,0)', 'policy(1,0,0,0)', 'done()'][s.decisions - 1]!
  const c = await f.load({ planner: 'session', policy })
  for (const goal of ['向前并转向，然后站稳', '请再走一次']) {
    expect(await c.run(goal, 'human')).toMatchObject({ phase: 'completed', step: 4 })
  }
})

test('用户不等迟到的 S2 结果，停止后不能再唤醒', async () => {
  const f = fixture()
  let answer!: (v: string) => void
  f.ports.decide = () =>
    new Promise((resolve) => {
      answer = resolve
    })
  const c = await f.load({ planner: 'session' })
  const run = c.run('规划长任务', 'human')
  await eventually(() => Boolean(answer))
  await c.steer('j1 to 0.4 rad', 'human')
  await eventually(() => f.actions.length > 4)
  const stop = await c.stop('USER_STOP'),
    n = f.actions.length
  expect(stop.phase).toBe('stopped')
  expect(stop.feedback.stepIndex).toBe(n * 5)
  expect(f.stops()).toBe(1)
  answer('move("j1",-0.45)')
  await run
  await sleep(25)
  expect(f.actions).toHaveLength(n)
  expect(f.listeners.size).toBe(0)
  await expect(c.steer('home()', 'human')).rejects.toThrow('DIRECT_NOT_RUNNING')
})

test('模型只建议一个有界步骤，预算耗尽不再请求，异常不能伪报完成', async () => {
  const f = fixture()
  f.ports.decide = async () => 'wait(0.01)'
  const c = await f.load({ planner: 'session' })
  expect(await c.run('持续观察', 'human')).toMatchObject({
    phase: 'failed',
    lastError: 'DIRECT_DECISION_LIMIT',
    decisions: 8,
  })
  f.ports.decide = async () => 'wait(1)\nhome()'
  expect(await c.run('不确定', 'human')).toMatchObject({ phase: 'failed', lastError: 'DIRECT_ONE_STEP_REQUIRED' })
  f.lock()
  expect(() => c.run('home()', 'human')).toThrow('READ_ONLY')
  expect(f.actions).toHaveLength(0)
})

test('世界失效、外部停止和并发启动不能偷偷接管', async () => {
  const f = fixture()
  const a = {
    worldId: 'world',
    expectedGeneration: 2,
    robotId: 'robot',
    target: { kind: 'joint' as const, positions: [0.2] },
  }
  const results = await Promise.allSettled([f.stream.start('one', f.sim, a), f.stream.start('one', f.sim, a)])
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  const id = f.stream.list('one')[0]!.streamId
  expect(() => f.stream.status('two', id)).toThrow()
  await f.stream.stop('one', id)
  const c = await f.load()
  const run = c.run('wait(2)\nhome()', 'human')
  await eventually(() => c.status().current === 'wait')
  for (const fn of f.listeners) fn({ entityIds: ['other'], expectedGeneration: 2 })
  expect(c.active).toBe(true)
  for (const fn of f.listeners) fn({ entityIds: ['robot'], expectedGeneration: 2 })
  expect(await run).toMatchObject({ phase: 'stopped', stopReason: 'EXTERNAL_SIM_STOP' })
  f.stale()
  expect(await c.run('home()', 'human')).toMatchObject({ phase: 'failed', lastError: 'STALE' })
})

test('原先持续振荡的 0.32 rad 目标和连续重定向在约束内收敛', () => {
  const limits = { maxVelocity: 1.5, maxAcceleration: 6, maxJerk: 40 }
  for (const goals of [[0.32], [0.72, -0.33], [0.87, -0.32, 0.17]]) {
    let state = { position: 0, velocity: 0, acceleration: 0 }
    for (let n = 0; n < 225; n++) {
      const prev = state
      state = stepBoundedJerkOtg(prev, goals[Math.min(Math.floor(n / 15), goals.length - 1)]!, 0.02, limits).state
      expect(Math.abs(state.acceleration - prev.acceleration)).toBeLessThanOrEqual(0.8000001)
      expect(Math.abs(state.velocity)).toBeLessThanOrEqual(limits.maxVelocity)
    }
    expect(state.position).toBeCloseTo(goals.at(-1)!, 4)
  }
})

test('相机检查与循环借用当前会话采集根，回读后清除短期文件，拒绝跨会话链接', async () => {
  const root = await mkdtemp(join(tmpdir(), 'direct-scope-'))
  const f = fixture()
  try {
    const captureRoot = join(root, 'camera')
    const signal = new AbortController().signal
    const scope = { captureRoot, session: 'camera-session' }
    const folder = join(captureRoot, 'sessions', 'camera-session')
    const capture = f.sim.capture.bind(f.sim)
    let used = ''
    f.sim.capture = async (world, options) => {
      used = options.outputDir
      return capture(world, options)
    }
    expect((await captureFrame(f.sim, target, 'free', signal, scope)).length).toBeGreaterThan(32)
    expect(used.startsWith(join(folder, 'lya-control-'))).toBe(true)
    expect(await readdir(folder)).toEqual([])
    await expect(
      captureFrame(f.sim, target, 'free', signal, { captureRoot: 'relative', session: 'camera-session' }),
    ).rejects.toThrow('DIRECT_CAMERA_SCOPE_INVALID')
    const other = join(root, 'other')
    await mkdir(other)
    await symlink(other, join(captureRoot, 'sessions', 'foreign'), 'dir')
    await expect(captureFrame(f.sim, target, 'free', signal, { captureRoot, session: 'foreign' })).rejects.toThrow(
      'DIRECT_CAMERA_SCOPE_INVALID',
    )
    expect(await readdir(other)).toEqual([])
    f.sim.capture = async () => {
      throw Error('CAMERA_UNAVAILABLE')
    }
    await expect(captureFrame(f.sim, target, 'free', signal, scope)).rejects.toThrow('CAMERA_UNAVAILABLE')
    expect(await readdir(folder)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('真实 DSH 会话路由 + 脚本化视觉响应：图像随实测帧发送，模型没有宿主工具执行权', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-vision-test-'))
  const ctx = new Context(),
    f = fixture()
  try {
    await ctx.plugin(Timer)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AttachmentLocal, { dshHome: dir })
    const h = await mountAgentLoopTestHarness(ctx)
    const adapter = new MockAdapter([textResponse('move("j1",0.2)'), textResponse('done()')])
    const resolve = adapter.resolveModel.bind(adapter)
    adapter.resolveModel = async (p, m) => ({ ...(await resolve(p, m)), inputModalities: ['text', 'image'] })
    ctx.llm.registerAdapter(['vision-test'], adapter)
    const agent = await h.create(
      SessionId('direct-vision'),
      { provider: 'vision-test', model: 'fixture' },
      { cwd: dir },
    )
    const profile: ControlProfile = { planner: 'session', vision: { camera: 'free' } }
    Object.assign(f.ports, await modelDecision(ctx, agent, f.sim, profile, new AbortController().signal))
    const c = await f.load(profile)
    expect(adapter.requests).toHaveLength(0)
    const result: DirectStatus = await c.run('朝图像里的标记转动', 'human')
    if (result.lastError) throw new Error(result.lastError)
    expect(result.phase).toBe('completed')
    expect(result.decisions).toBe(2)
    expect(adapter.requests).toHaveLength(2)
    expect(
      adapter.requests.every((r) => r.tools === undefined && r.messages[0]?.content.some((b) => b.type === 'image')),
    ).toBe(true)
    expect(JSON.stringify(adapter.requests[1]?.messages)).toContain(result.feedback.frameId)
  } finally {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('VLA 的任务超时与结束都阻止后续运动，控制窗口完成不算任务成功', async () => {
  for (const termination of ['timeout', 'check_success']) {
    const f = fixture()
    f.ports.runSource = async () => ({ runId: 'official', controls: 10, termination })
    const c = await f.load({ planner: 'local', vla, program: 'vla(0.5)\nmove("j1",0.5)' })
    const done = await c.run('运行程序', 'human')
    expect(done.phase).toBe(termination === 'timeout' ? 'failed' : 'completed')
    expect(done.sourceResult).toMatchObject({ controls: 10, termination })
    expect(f.actions).toHaveLength(0)
  }
})

test('会话模型只给具名动作，S0 草稿按固定坐标系编译，过程中没有控制调用', async () => {
  const f = fixture()
  f.ports.decide = async () => 'done()'
  const c = await f.load({ planner: 'session', policy })
  const schema = c.status()
  const raw = ['STAND(0.8,0)', 'LEFT_TURN(2,0.25)', 'RIGHT_STEP(1,0.16)', 'BACK(1,0.1)', 'STAND(1,0)'].join('\n')
  const side = 'STAND(0.8,0)\nLEFT_STEP(1.2,0.16)\nSTAND(1,0)'
  const goal = '原地站稳0.8秒，接着以0.16米每秒向左侧移1.2秒，最后静止1秒。'
  expect(() => compileDraft(side.replace('0.16','0.18'), schema, goal)).toThrow('DIRECT_DRAFT_SPEED')
  expect(() => compileDraft(side, schema, goal.replace('米','弧度'))).toThrow('DIRECT_DRAFT_SPEED')
  expect(() => compileDraft(side, schema, goal.replace('1.2秒','1.4秒'))).toThrow('DIRECT_DRAFT_DURATION')
  expect(compileDraft(side, schema, goal).step).toBe(3)
  expect(compileDraft(side, schema, '向左移动 1.2 秒，每秒 0.16 米。').step).toBe(3)
  expect(compileDraft(side, schema, 'Step left at 0.16 m/s for 1.2 seconds').step).toBe(3)
  expect(compileDraft(side, schema, 'G1 侧移').step).toBe(3)
  expect(requestedDirections('向左侧移，再右转，后退两秒')).toEqual(['LEFT_STEP', 'RIGHT_TURN', 'BACK'])
  expect(requestedDirections('在左边的桌子旁站稳')).toEqual([])
  expect(requestedDirections('Step left, turn right and move forward.')).toEqual(['LEFT_STEP','RIGHT_TURN','FORWARD'])
  expect(() => compileDraft('STAND(0.8,0)\nLEFT_TURN(1.2,0.16)\nSTAND(1,0)', schema, '向左侧移 1.2 秒')).toThrow('DIRECT_DRAFT_DIRECTION')
  expect(() => compileDraft(raw, schema, '右转、右移、后退')).toThrow('DIRECT_DRAFT_DIRECTION')
  expect(compileDraft(raw, schema, '向左原地转身，向右侧移，最后往后走')).toEqual({
    lastProgram: 'policy(0.8,0,0,0)\npolicy(2,0,0,0.25)\npolicy(1,0,-0.16,0)\npolicy(1,-0.1,0,0)\npolicy(1,0,0,0)',
    step: 5,
  })
  for (const invalid of [
    'STAND(0.8,0)\nFORWARD(1,0.1)', 'policy(1,1,0,0)', 'STAND(1,0)\nSTAND(1,0)',
    'STAND(0.81,0)', 'STAND(2.6,0)', 'STAND(1,0.2)', 'STAND(1,0)\nimport os', 'STAND(1,0);done()',
    'STAND(1,0)\nLEFT_TURN(1,-0.2)\nSTAND(1,0)', 'STAND(1,0)\nLEFT_STEP(1,0.2)\nSTAND(1,0)',
    'STAND(1,0)\nFORWARD(1,0.23)\nSTAND(1,0)', 'STAND(1,0)\nRIGHT_TURN(1,0.31)\nSTAND(1,0)',
    ['STAND','FORWARD','STAND','BACK','STAND'].map(k => k + '(2.5,' + (k === 'STAND' ? 0 : 0.1) + ')').join('\n'),
    Array(9).fill('STAND(1,0)').join('\n'), 'STAND(1,0)\nconstructor(1,0)\nSTAND(1,0)',
  ]) expect(() => compileDraft(invalid, schema)).toThrow(/DIRECT_DRAFT/)
  expect(() => compileDraft(raw, { ...schema, profile: { planner: 'local', policy } })).toThrow('DIRECT_DRAFT_POLICY_REQUIRED')
  expect(() => compileDraft(raw, { ...schema, profile: { planner: 'session', policy, vla } })).toThrow('DIRECT_DRAFT_POLICY_REQUIRED')
  expect(f.sources).toEqual(['check:policy'])
  expect(f.actions).toHaveLength(0)
  expect(c.status()).toEqual(schema)
})

test('S1 技能和连续 S0 合并为一条策略序列，程序加载阶段不执行动作', async () => {
  const f = fixture()
  const robot = newCanvasNode('robot', 0, 0, { entityId: target.entityId })
  const s2 = newCanvasNode('s2', 0, 0), s1 = newCanvasNode('s1', 0, 0, { preset: 'forward' })
  const finish = newCanvasNode('s0', 0, 0, { program: 'policy(0.4,0,0,0)' })
  const p = newCanvasNode('policy', 0, 0)
  const build = compileCanvas({
    name: '单实例连续控制', version: 1, nodes:[s1, finish, robot, s2, p],
    edges: [[s2,s1],[s1,finish],[p,finish],[finish,robot]].map(([a,b], i) => ({ id:String(i), from:a!.id, to:b!.id })),
  })
  expect(build.issues).toEqual([])
  const lane = build.lanes[0]!
  const supervisor = { source: 'builtin' as const, preset: 'feedback', focus: '' }
  const seen: unknown[] = []
  f.ports.runSource = async (primitive,signal,sequence) => {
    signal.throwIfAborted()
    seen.push({ primitive, sequence })
    return {runId:'continuous',controls:210,segments:sequence?.segments.length}
  }
  const c = await f.load({ planner:'local', program:lane.program, supervisor, policy })
  expect(seen).toEqual([])
  const done = await c.run('运行程序', 'human')
  expect(done).toMatchObject({phase:'completed',step:4,lastPolicyRun:'continuous'})
  expect(seen).toEqual([{
    primitive:{op:'policy',seconds:0.8,command:[0,0,0]},
    sequence:{supervisor,wam:undefined,segments:[...s1.config.commands!, { seconds:0.4, vx:0, vy:0, yaw:0 }]},
  }])
  f.stale()
  expect((await c.run('运行程序', 'human')).phase).toBe('failed')
  expect(seen).toHaveLength(1)
})

test('仅给已绑定、受监督的纯行走意图启用紧凑指令', () => {
  const profile: ControlProfile = {
    planner: 'session', policy, supervisor: { source: 'builtin', preset: 'feedback', focus: '' },
  }
  const focus = '向前走两秒然后停下'
  expect(gaitRequest({ profile, focus })).toBe(true)
  expect(gaitRequest({ profile, focus: '前进后抬起手臂' })).toBe(false)
  expect(gaitRequest({ profile, focus: 'walk then pick up the box' })).toBe(false)
  expect(gaitRequest({ profile: { ...profile, supervisor: undefined }, focus })).toBe(false)
  expect(gaitRequest({ profile: { ...profile, vla }, focus })).toBe(false)
  expect(gaitRequest({ profile: { ...profile, policy: undefined }, focus })).toBe(false)
})

test('行走提案不能交换时长和速度，不能换轴或改方向', async () => {
  const f = fixture()
  f.ports.decide = async () => 'done()'
  const schema = (await f.load({ planner: 'session', policy })).status()
  const goal = '以 0.20 米每秒的速度向正前方走 2 秒，侧向和转速均为 0。'
  const exact = exactWalkingCall(goal)!
  expect(exact).toEqual([2, 0.2, 0, 0])
  checkWalkingCall(exact, 'policy(2.00, 0.2, 0, 0)', schema)
  for (const bad of ['0.2,0.2,0,0','2,0.15,0,0','2,-0.2,0,0','2,0,0.2,0','2,0.2,0,0.1'])
    expect(() => checkWalkingCall(exact, 'policy(' + bad + ')', schema)).toThrow('DIRECT_GAIT_MISMATCH')
  expect(exactWalkingCall('前进两步')).toBeUndefined()
  expect(exactWalkingCall('先前进 1 秒，每秒 0.1 米，再后退 1 秒')).toBeUndefined()
  expect(() => exactWalkingCall('左转 1 秒，每秒 0.1 米')).toThrow('DIRECT_GAIT_UNIT')
  expect(f.actions).toHaveLength(0)
})

test('只对整句停止指令优先制动，不截断计划末尾的停止动作', () => {
  for (const t of ['立即改为停下', '请停止', '马上停住', '现在停止', 'stop now', 'please halt'])
    expect(stopIntent(t)).toBeTrue()
  for (const t of ['先前进，然后停下', '站稳1秒，继续前进', 'do not stop now'])
    expect(stopIntent(t)).toBeFalse()
})

test('明确视觉顺序规划要逐项确认单位，不能预测依赖下一帧的条件动作', () => {
  const focus = '请参考机身图像，先以每秒0.2米前进1.6秒，再以每秒0.25弧度左转1.4秒。'
  expect(orderedWalkingCalls(focus)).toEqual([[1.6, 0.2, 0, 0], [1.4, 0, 0, 0.25]])
  expect(orderedWalkingCalls(focus.replace('再以', '如果看见桌子就以'))).toBeUndefined()
  expect(() => orderedWalkingCalls(focus.replace('0.25弧度', '0.25米'))).toThrow('DIRECT_GAIT_UNIT')
})
