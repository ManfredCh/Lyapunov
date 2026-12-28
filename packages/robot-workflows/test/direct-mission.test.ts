import { expect, test } from 'bun:test'
import type { SimWorlds } from '../../sim-contract/src/index.ts'
import type { ControlProgress } from '../../sim-contract/src/control-sources.ts'
import { DirectController, type DirectPorts } from '../src/direct-control.ts'
import type { ControlProfile, DirectStatus } from '../src/direct-program.ts'
import { RealtimeStreamRegistry } from '../src/realtime-stream.ts'

const target = { sceneId: 's', worldId: 'w', entityId: 'g1', expectedGeneration: 1, expectedRevision: 3 }
const policy = { provider: 'github', modelId: 'g1/walk', revision: 'pinned' }
const profile = (maxRounds = 52, maxSeconds = 180): ControlProfile =>
  ({ planner: 'session', policy, mission: { maxRounds, maxSeconds } })
const step = 'policy(0.4,0.2,0,0)'
const goal = '持续巡视走廊，根据反馈决定是否完成'

function fixture() {
  const position = { x: 0, y: 0, yaw: 0, index: 0, advance: 1, revision: 3, visible: true }
  const seen: DirectStatus[] = []
  const calls: number[][] = []
  const sent: Array<(p: ControlProgress) => void> = []
  const sim = {
    describe: async () => ({ entityId: 'g1', expectedGeneration: 1, controlledJointNames: ['leg'], joints: [{name:'leg', unit:'rad'}] }),
    observe: async () => ({
      worldId: 'w', generation: 1, sceneRevision: position.revision, stepIndex: position.index,
      simTime: position.index * 0.002, frameId: 'f' + position.index,
      entities: [{ entityId: 'g1', joints: { names: ['leg'], positions: [0] }, transform: position.visible ? {
        position: [position.x, position.y, 0.76],
        quaternion: [0, 0, Math.sin(position.yaw / 2), Math.cos(position.yaw / 2)],
      } : undefined }],
    }),
  } as unknown as SimWorlds
  const ports: DirectPorts = {
    sessionId: 's', sim, assertWritable() {}, async checkBinding() {}, async checkSource() {}, async tcp() {},
    async decide(s) {
      seen.push(s)
      return s.decisions <= 42 ? step : 'done()'
    },
    async runSource(p, signal, sequence, progress) {
      if (p.op !== 'policy') throw Error('unexpected')
      signal.throwIfAborted()
      calls.push(p.command)
      if (progress) sent.push(progress)
      const [vx, vy, yaw] = p.command as [number, number, number]
      position.index += 200
      const scale = position.advance * p.seconds
      position.x += (vx * Math.cos(position.yaw) - vy * Math.sin(position.yaw)) * scale
      position.y += (vx * Math.sin(position.yaw) + vy * Math.cos(position.yaw)) * scale
      position.yaw += yaw * scale
      progress?.({ controls: 1, stepIndex: position.index - 190 })
      return {runId: String(position.index), controls: 20, segments: sequence?.segments.length}
    },
  }
  return { position, ports, seen, calls, sent,
    load: (p = profile(), owner: DirectStatus['owner'] = 'human') =>
      DirectController.load(ports, new RealtimeStreamRegistry(), target, p, owner) }
}

test('长任务超过旧 8 轮和 32 步，滚动摘要、事件流与真实观测保持一致', async () => {
  const r = fixture()
  const c = await r.load()
  const s = await c.run(goal, 'human')
  expect(s).toMatchObject({ phase: 'completed', decisions: 43, step: 42, missionProgress: {
    completed: 42, firstStep: 0, lastStep: 8400, stalled: 0,
  } })
  expect(s.completedCalls).toHaveLength(12)
  expect(r.seen.every((v,i) => v.feedback.stepIndex === i * 200 && (v.missionProgress?.completed ?? 0) === i)).toBe(true)
  expect(s.events).toHaveLength(160)
  const events = s.events!
  expect(events.every((e,i) => e.seq === events[0]!.seq + i && e.at > 0 && e.intent === s.intent)).toBe(true)
  expect(events.at(-1)).toMatchObject({ layer: 'S2', kind: 'stop', round: 43 })
  const n = events.at(-1)!.seq
  r.ports.decide = async () => 'done()'
  const next = await c.run('观察当前场景', 'human')
  expect(next.events!.at(-1)!.seq).toBeGreaterThan(n)
  expect(next.missionProgress).toBeUndefined()
  expect(next.step).toBe(0)
})

test('只有人类显式会话策略能启用任务，限制不可由调用方改写', async () => {
  const r = fixture()
  await expect(r.load(profile(), 'agent')).rejects.toThrow('DIRECT_MISSION_HUMAN_REQUIRED')
  for (const bad of [profile(0), profile(257), profile(3.5), profile(1,0), profile(1,1801),
    { ...profile(), vla: policy }, { ...profile(), policy: undefined }])
    await expect(r.load(bad)).rejects.toThrow('DIRECT_MISSION_INVALID')
  await expect(r.load({ ...profile(), planner: 'local' })).rejects.toThrow('DIRECT_MISSION_HUMAN_REQUIRED')
  const p = profile(3), c = await r.load(p)
  p.mission!.maxRounds = 99
  expect(() => c.run(goal, 'agent')).toThrow('DIRECT_MISSION_HUMAN_REQUIRED')
  const s = await c.run(goal, 'human')
  expect(s).toMatchObject({ phase: 'stopped', stopReason: 'DIRECT_MISSION_ROUND_LIMIT', decisions: 3, step: 3 })
  expect(r.calls).toHaveLength(3)
})

test('世界推进而基座不动、逆行或悬空等候三轮后中止，没有第 4 条命令', async () => {
  for (const state of ['still','wrong','hold']) {
    const r = fixture()
    r.position.advance = state === 'wrong' ? -1 : 0
    if (state === 'hold') r.ports.decide = async () => 'policy(0.2,0,0,0)'
    const s = await (await r.load()).run(goal,'human')
    expect(s).toMatchObject({ phase: 'stopped', stopReason: 'DIRECT_MISSION_STALLED', missionProgress: { stalled: 3 } })
    expect(r.calls).toHaveLength(3)
  }
})

test('转角读回跨过正负 π 时不跳变，连续转动仍能进展', async () => {
  const r = fixture()
  r.position.yaw = Math.PI - 0.02
  r.ports.decide = async s => s.decisions > 5 ? 'done()' : 'policy(0.4,0,0,0.2)'
  const s = await (await r.load()).run(goal,'human')
  expect(s.missionProgress?.lastYawRad).toBeCloseTo(0.08)
  expect(s.phase).toBe('completed')
})

test('有限任务仍拒绝重放，任务时长和约束不扩大单次动作', async () => {
  const r = fixture()
  const c = await r.load()
  expect(await c.run('前进一次', 'human')).toMatchObject({ phase:'failed', lastError:'DIRECT_REPEATED_POLICY', step:1 })
  for (const text of ['wait(0.1)','policy(0.21,0,0,0)','policy(2.52,0,0,0)','policy(0.4,0.23,0,0)',
    'policy(0.4,0,0.19,0)','policy(0.4,0,0,0.31)']) {
    r.ports.decide = async () => text
    expect(await c.run(goal, 'human')).toMatchObject({ phase:'failed', lastError:'DIRECT_MISSION_ACTION_LIMIT', step:0 })
  }
  expect(r.calls).toHaveLength(1)
})

test('模型迟到时墙钟预算会撤销请求且不再提交动作', async () => {
  const r = fixture()
  let release!: (value: string) => void
  let abort!: AbortSignal
  r.ports.decide = (_s, signal) => { abort = signal; return new Promise(resolve => { release = resolve }) }
  const c = await r.load(profile(256, 1))
  const s = await c.run(goal, 'human')
  expect(s).toMatchObject({ phase: 'stopped', stopReason: 'DIRECT_MISSION_TIME_LIMIT' })
  expect(abort.aborted).toBe(true)
  release(step)
  await Promise.resolve()
  expect(r.calls).toHaveLength(0)
})

test('人工改令抢占旧请求，已关闭执行器的迟到回调不写新事件', async () => {
  const r = fixture()
  let ready!: () => void, release!: (value: string) => void
  const paused = new Promise<void>(resolve => { ready = resolve })
  r.ports.decide = async s => {
    if (s.decisions < 4) return step
    ready()
    return new Promise(resolve => { release = resolve })
  }
  const c = await r.load()
  const run = c.run(goal, 'human')
  await paused
  await c.steer('改为右转1秒', 'human')
  const s = await run
  expect(s).toMatchObject({ phase:'completed', intent:2, decisions:4, intentSource:'local-gait' })
  expect(r.calls.at(-1)).toEqual([0,0,-0.25])
  release(step)
  r.sent.forEach(report => report({ controls: 500, stepIndex: 5000 }))
  expect(c.status().events).toEqual(s.events)
  expect(r.calls).toHaveLength(4)
})

test('不泄露模型额外文字、原始异常和目标中的敏感文本', async () => {
  const r = fixture()
  const c = await r.load()
  r.ports.decide = async () => step + '\n# unused-private-note'
  const s = await c.run('巡视 private-goal', 'human')
  expect(s.lastError).toBe('DIRECT_MODEL_EXTRA_OUTPUT')
  expect(s.lastProgram).toBeUndefined()
  expect(JSON.stringify(s.events)).not.toContain('private')
  r.ports.decide = async () => { throw Error('SECRET_PRIVATE_EXCEPTION') }
  const failed = await c.run('巡视 private-goal', 'human')
  expect(JSON.stringify(failed.events)).not.toContain('SECRET')
  expect(r.calls).toHaveLength(0)
})

test('无有效实体位姿不能启动长任务行走，错误世界不能继续下一步', async () => {
  const r = fixture()
  r.position.visible = false
  const c = await r.load()
  expect((await c.run(goal, 'human')).lastError).toBe('DIRECT_MISSION_POSE_UNAVAILABLE')
  expect(r.calls).toHaveLength(0)
  r.position.visible = true
  r.ports.decide = async () => { r.position.revision++; return step }
  expect((await c.run(goal,'human')).lastError).toBe('DIRECT_STALE_FRAME')
  expect(r.calls).toHaveLength(0)
})
