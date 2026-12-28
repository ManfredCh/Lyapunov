import { expect, test } from 'bun:test'
import type { CanvasConfig, CanvasKind, ControlCanvas } from '../../robot-workflows/src/control-canvas.ts'
import {
  bindLane, inspectCanvas, laneRobot, policyFor, prepareG1,
  type ControlCanvasPorts, type Instance,
} from '../src/control-canvas-runtime.ts'

const target = { sceneId: 'scene', entityId: 'g1-a', worldId: 'old', expectedGeneration: 4, expectedRevision: 8 }
const identity = { provider: 'github', modelId: 'fixture/gait', revision: 'fixed' }
const adapterId = 'unitree-g1-12dof-v1'
const g1: Instance = { entityId: target.entityId, name: 'G1', adapterId }
const other: Instance = { entityId: 'other', name: 'G1', robot: 'unitree_go2' }
const applied = { ...g1, policy: identity }
const source = { adapterId, identity }
const input = { kind: 'policy', ...target, identity }

// 只允许各测试明确声明的命令。额外下载、安装、执行、打开世界或后台读取都会失败。
function fixture(replies: Record<string, unknown> = {}) {
  const calls: [string, Record<string, unknown>][] = []
  const activations: unknown[] = []
  const ports: ControlCanvasPorts = {
    async command(name, args) {
      calls.push([name, args])
      if (!Object.hasOwn(replies, name)) throw Error('未授权的测试调用 ' + name)
      return replies[name]
    },
    async read() { throw Error('绑定期间不应执行直控读取') },
    current: () => true,
    onActivated: value => { activations.push(value) },
  }
  return { calls, activations, ports }
}

function graph(program: string, sources: Partial<Record<CanvasKind, CanvasConfig>> = {}): ControlCanvas {
  const configs: Partial<Record<CanvasKind, CanvasConfig>> = { robot: { robot: 'unitree_g1' }, s0: { program }, ...sources }
  const kinds = Object.keys(configs) as CanvasKind[]
  return {
    version: 1, name: '绑定检查',
    nodes: kinds.map(kind => ({ id: kind, kind, label: kind, x: 0, y: 0, config: configs[kind]! })),
    edges: kinds.filter(k => k !== 'robot').map(from => ({
      id: 'edge-' + from, from, to: from === 'wam' ? 's2' : from === 's0' ? 'robot' : 's0',
    })),
  }
}
const walk = 'policy(1,0.2,0,0)'
function lane(canvas: ControlCanvas) {
  const build = inspectCanvas(canvas)
  expect(build.issues).toEqual([])
  expect(build.lanes).toHaveLength(1)
  return build.lanes[0]!
}

test('显式实体优先，丢失或只有同名异型机器人时不回退', () => {
  const row = lane(graph(walk, { policy: {} }))
  expect(laneRobot(row, [other, g1], g1.entityId)).toBe(g1)
  expect(() => laneRobot(row, [other], other.entityId)).toThrow(/G1/)
  row.robot.config.entityId = g1.entityId
  expect(laneRobot(row, [other, g1], other.entityId)).toBe(g1)
  expect(() => laneRobot(row, [other], other.entityId)).toThrow()
})

test('已有绑定优先，否则只查一次本地来源且须有唯一适配器身份', async () => {
  const { ports, calls } = fixture({ policy_download_sources: { models: [{ ...source, adapterId: 'other' }, source] } })
  expect(await policyFor(ports, applied)).toEqual(identity)
  await expect(policyFor(ports, other)).rejects.toThrow()
  expect(calls).toEqual([])
  expect(await policyFor(ports, g1)).toEqual(identity)
  expect(calls).toEqual([['policy_download_sources', {}]])
  for (const models of [[], [{ adapterId }], [source, source], [{ ...source, adapterId: 'other' }]]) {
    const f = fixture({ policy_download_sources: { models } })
    await expect(policyFor(f.ports, g1)).rejects.toThrow(/唯一/)
    expect(f.calls).toEqual([['policy_download_sources', {}]])
  }
})

test('静态检查拒绝参数越界、缺失依赖和把会话视觉当成 VLA 权重', () => {
  for (const [canvas, code] of [
    [graph(walk), 'DIRECT_POLICY_NOT_BOUND'],
    [graph('vla(1)'), 'DIRECT_VLA_NOT_BOUND'],
    [graph('vla(1)', { vla: { source: 'session' } }), 'INVALID_MODEL'],
    [graph('home()', { wam: {}, s2: {} }), 'INVALID_MODEL'],
    [graph(walk, { policy: {}, s2: { source: 'custom', settings: '{' } }), 'INVALID_MODEL'],
    [graph(walk, { policy: {}, s2: {}, wam: { source: 'custom', settings: '{"horizonS":99}' } }), 'INVALID_MODEL'],
    [graph(walk, { policy: {}, s2: {}, wam: { source: 'github' } }), 'INVALID_MODEL'],
    [graph(walk, { policy: {}, s0: { program: walk, repeat: 9 } }), 'INVALID_REPEAT'],
  ] as const) {
    expect(inspectCanvas(canvas).issues.map(issue => issue.code)).toContain(code)
  }
})

test('独立传递 S2、WAM、S0 和行走策略，绑定变化或本体不适用时拒绝', async () => {
  const s2 = { source: 'github', preset: 'miniskydive', focus: '前进' } as const
  const wam = { source: 'custom', settings: '{"horizonS":0.3}' } as const
  const row = lane(graph(walk, { s2, wam, policy: {} }))
  const { ports, calls } = fixture()
  const result = await bindLane(row, applied, { ...target, entityId: other.entityId }, ports)
  expect(result.target).toEqual(target)
  expect(result.profile).toMatchObject({ planner: 'local', program: walk, policy: identity, supervisor: s2, wam })
  await expect(bindLane(row, { ...other, policy: identity }, target, ports)).rejects.toThrow(/G1/)
  ports.current = () => false
  await expect(bindLane(row, applied, target, ports)).rejects.toThrow()
  expect(calls).toEqual([])
})

test('已绑定 VLA 与会话相机分开选择，后者只发 vision 检查', async () => {
  const { ports, calls } = fixture({ robot_direct: {} })
  const row = lane(graph('vla(1)', { vla: { source: 'bound' } }))
  const linked = { ...g1, vision: { label: '视觉策略', identity: { ...identity, modelId: 'fixture/vla' } } }
  await expect(bindLane(row, g1, target, ports)).rejects.toThrow(/VLA/)
  await expect(bindLane(row, { ...g1, vision: { camera: 'head', label: '相机' } }, target, ports)).rejects.toThrow()
  const bound = await bindLane(row, linked, target, ports)
  expect(bound.profile).toEqual({ planner: 'local', program: 'vla(1)', vla: linked.vision.identity })
  expect(calls).toEqual([])
  const session = lane(graph('home()', { vla: { source: 'session', camera: ' head ' } }))
  const camera = await bindLane(session, linked, target, ports)
  expect(camera.profile).toEqual({ planner: 'session', program: 'home()', vision: { camera: 'head' } })
  expect(calls).toEqual([['robot_direct', { action: 'vision', ...target, profile: camera.profile }]])
  const stale = fixture()
  stale.ports.current = () => false
  await expect(bindLane(session, linked, target, stale.ports)).rejects.toThrow(/变化/)
  expect(stale.calls).toEqual([])
})

test('准备前核对本体与目标，已就绪不重建，缺失运行时和切换实例均不激活', async () => {
  const ready = fixture({ policy_load_state: { ready: true, applyEligible: true } })
  await expect(prepareG1(ready.ports, other, { ...target, entityId: other.entityId })).rejects.toThrow()
  await expect(prepareG1(ready.ports, applied, { ...target, entityId: 'g1-b' })).rejects.toThrow()
  expect(ready.calls).toEqual([])
  expect(await prepareG1(ready.ports, applied, target)).toBe('ready')
  expect(ready.calls).toEqual([['policy_load_state', input]])
  expect(ready.activations).toEqual([])
  const missing = fixture({ policy_load_state: { applyEligible: false, missing: [{ detail: '缺少 torch' }] } })
  await expect(prepareG1(missing.ports, applied, target)).rejects.toThrow(/torch/)
  expect(missing.calls).toEqual([['policy_load_state', input]])
  const stale = fixture({ policy_load_state: { applyEligible: true } })
  stale.ports.current = () => !stale.calls.length
  await expect(prepareG1(stale.ports, applied, target)).rejects.toThrow(/变化/)
  expect(stale.calls).toEqual([['policy_load_state', input]])
  expect(stale.activations).toEqual([])
})

test('显式建立世界仅接纳新代次、场景版本、实例与来源均一致的回执', async () => {
  const sceneId = target.sceneId
  const world = { sceneId, worldId: 'new', worldGeneration: 5, appliedSceneRevision: 9 }
  const match = { status: 'MATCHED', ...identity, sceneId, entityId: g1.entityId,
    worldId: world.worldId, worldGeneration: 5, sceneRevision: 9 }
  const result = { status: 'ACTIVE_MATCHED', identity, world, snapshot: { sceneId, revision: 9 }, match }
  const replies = { policy_load_state: { applyEligible: true }, policy_activate: result }
  const calls: [string,Record<string,unknown>][] = [['policy_load_state', input], ['policy_activate', input]]
  const valid = fixture(replies)
  expect(await prepareG1(valid.ports, applied, target)).toBe('rebuilt')
  expect(valid.calls).toEqual(calls)
  expect(valid.activations).toEqual([result])
  const switched = fixture(replies)
  switched.ports.current = () => switched.calls.length < 2
  await expect(prepareG1(switched.ports, applied, target)).rejects.toThrow(/变化/)
  expect(switched.calls).toEqual(calls)
  expect(switched.activations).toEqual([])
  for (const bad of [{ worldGeneration: 4 }, { sceneRevision: 8 }, { entityId: 'g1-b' },
    { revision: 'different' }, { status: 'BLOCKED' }, { worldId: 'old' }]) {
    const f = fixture({ ...replies, policy_activate: { ...result, match: { ...match, ...bad } } })
    await expect(prepareG1(f.ports, applied, target)).rejects.toThrow()
    expect(f.calls).toEqual(calls)
    expect(f.activations).toEqual([])
  }
})

test('G1 会话 S2 与绑定策略沿用内置逐周期反馈，生成草稿前不请求模型', async () => {
  const s2 = { source: 'session', focus: '走两秒后站稳' } as const
  const { ports, calls } = fixture()
  const program = 'policy(0.8,0,0,0)\npolicy(2,0.2,0,0)\npolicy(1,0,0,0)'
  const row = lane(graph(program, { s2, policy: {} }))
  const result = await bindLane(row, applied, target, ports)
  expect(calls).toEqual([])
  expect(result.profile).toEqual({
    planner: 'session', policy: identity, program,
    supervisor: { source: 'builtin', preset: 'feedback', focus: s2.focus },
  })
})

test('G1 的 S1 即使未接 S2，也要沿用单个带反馈的策略进程，不在绑定阶段自动执行', async () => {
  const { ports, calls } = fixture()
  const row = lane(graph(walk, { s1: { commands: [{ seconds: 1, vx: 0, vy: 0, yaw: 0 }] }, policy: {} }))
  const result = await bindLane(row, applied, target, ports)
  expect(result.profile).toEqual({ planner: 'local', policy: identity, program: 'policy(1,0,0,0)\n'+walk,
    supervisor: { source: 'builtin', preset: 'feedback', focus: '' } })
  expect(calls).toEqual([])
})

test('本地颜色跟随可与 WAM、会话视觉同时绑定，拒绝非 G1、非行走程序和过期机位',async()=>{
  const live={camera:'@body',color:'blue' as const,targetArea:.12,interval:5}
  const s2={source:'builtin' as const,live}
  const {ports,calls}=fixture()
  const active=lane(graph(walk,{s2,policy:{},wam:{}}))
  const bound=await bindLane(active,applied,target,ports)
  expect(bound.profile).toMatchObject({live,planner:'local'})
  expect(bound.profile.vision).toBeUndefined()
  expect(calls).toHaveLength(0)
  for (const invalid of [{interval:1},{interval:26},{interval:3.5},{targetArea:0},{targetArea:.9},{camera:' '}])
    expect(inspectCanvas(graph(walk,{policy:{},s2:{...s2,live:{...live,...invalid}}})).issues.length).toBeGreaterThan(0)
  expect(inspectCanvas(graph('home()',{policy:{},s2})).issues.length).toBeGreaterThan(0)
  expect(inspectCanvas(graph('wait(1)',{s2})).issues.length).toBeGreaterThan(0)
  expect(inspectCanvas(graph(walk,{policy:{},s2,vla:{source:'bound'}})).issues.length).toBeGreaterThan(0)
  await expect(bindLane(active,other,target,ports)).rejects.toThrow('G1')
  const camera=fixture({robot_direct:{available:true}})
  const both=await bindLane(lane(graph(walk,{s2,policy:{},vla:{source:'session',camera:'mast'}})),applied,target,camera.ports)
  expect(both.profile).toMatchObject({live,vision:{camera:'mast'},planner:'session'})
  expect(camera.calls).toHaveLength(1)
})

test('S1 开放词汇保留本地目标与机位，不能激活会话图像传输或以无效目标降级', async () => {
  const live={camera:'@body',color:'green' as const,targetArea:.12,interval:4,query:'  黑色椅子  '}
  const s2={source:'session' as const,live}
  const {ports,calls}=fixture()
  const bound=await bindLane(lane(graph(walk,{policy:{},s2})),applied,target,ports)
  expect(bound.profile.live).toEqual({...live,query:'黑色椅子'})
  expect(bound.profile.vision).toBeUndefined()
  for (const query of ['','  ',' a\n','a'.repeat(121)]) {
    const build=inspectCanvas(graph(walk,{policy:{},s2:{...s2,live:{...live,query}}}))
    expect(build.issues.length).toBeGreaterThan(0)
    await expect(bindLane(build.lanes[0]!,applied,target,ports)).rejects.toThrow('视觉跟随')
  }
  expect(calls).toHaveLength(0)
})
