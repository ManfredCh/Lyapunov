import { expect, test } from 'bun:test'
import { compileCanvas, newCanvasNode } from '../src/canvas-compiler.ts'
import { g1Canvas } from '../src/g1-templates.ts'
import { projectSkillPlan, servoStep } from '../src/live-skills.ts'
import type { CanvasCommand, ControlCanvas } from '../src/control-canvas.ts'

const stand = 'policy(1,0,0,0)'
const forward = 'policy(2,0.2,0,0)'
const goal = [stand, forward, stand].join('\n')

function base() {
  const g = g1Canvas('g1-forward', 'alpha')
  g.nodes.find(n => n.id === 's2')!.config = { source: 'session', focus: '上一个目标' }
  return g
}

function lane(g: ControlCanvas, robotId = 'robot') {
  const result = compileCanvas(g)
  expect(result.issues).toEqual([])
  return result.lanes.find(l => l.robot.id === robotId)!
}

test('把草稿投影为 S1 任务和唯一的 S0 末段，旧窗口不会重复，允许再次调整', () => {
  const g = base(), before = structuredClone(g)
  const first = projectSkillPlan(g, 'robot', goal)
  expect(g).toEqual(before)
  const a = lane(first)
  expect(a.s2?.config).toEqual({ source: 'session', focus: '' })
  expect(a.s1.map(n => n.label)).toEqual(['站稳', '前进'])
  expect(a.s0).toHaveLength(1)
  expect(a.s0[0]!.id).toBe('s0')
  expect(a.s0[0]!.config).toEqual({ program: stand, repeat: 1 })
  expect(a.program).toBe(goal)
  expect(a.steps).toBe(3)
  expect(a.durationS).toBe(4)
  expect(a.robot.config.entityId).toBe('alpha')
  const moves = [stand, 'policy(1,-0.1,0,0)', 'policy(1,0,0.15,0)', 'policy(1,0,-0.1,0)',
    'policy(1,0,0,0.2)', 'policy(1,0,0,-0.2)', stand].join('\n')
  const second = projectSkillPlan(first, 'robot', moves)
  const b = lane(JSON.parse(JSON.stringify(second)))
  expect(b.s1.map(n => n.label)).toEqual(['站稳', '后退', '左移', '右移', '左转', '右转'])
  expect(b.program).toEqual(moves)
  expect(second.nodes.filter(n => n.kind === 's1')).toHaveLength(6)
  expect(lane(first).program).toEqual(goal)
  const onlyHold = lane(projectSkillPlan(second, 'robot', stand))
  expect(onlyHold.s1).toEqual([])
  expect(onlyHold.program).toBe(stand)
})

test('共享 S2 时仅分离目标链，WAM、相机、策略和其他机器人保留', () => {
  const g = base()
  const vla = newCanvasNode('vla', 0, 0, { source: 'session', camera: 'camera-1' })
  const wam = newCanvasNode('wam', 0, 150, { source: 'builtin', preset: 'kinematic' })
  const other = newCanvasNode('robot', 680, 400, { entityId: 'beta', robot: 'unitree_g1' })
  const otherS0 = newCanvasNode('s0', 322, 403)
  g.nodes.push(vla, wam, other, otherS0)
  for (const [from, to] of [[vla.id,'s2'],[wam.id,'s2'],['s2',otherS0.id],
    ['policy',otherS0.id],[otherS0.id,other.id]] as const)
    g.edges.push({ id: 'edge' + g.edges.length, from, to })
  const before = structuredClone(g)
  const previous = lane(g, other.id)
  const a = projectSkillPlan(g, 'robot', goal)
  const plan = lane(a)
  expect(g).toEqual(before)
  expect(lane(a, other.id)).toEqual(previous)
  expect(plan.s2?.id).not.toBe('s2')
  expect(plan.s2?.config.focus).toBe('')
  expect(plan.wam).toEqual(wam)
  expect(plan.vla).toEqual(vla)
  expect(plan.policy?.config.source).toBe('bound')
  const second = projectSkillPlan(a, 'robot', goal)
  expect(second.nodes.length).toBe(a.nodes.length)
  expect(second.edges.length).toBe(a.edges.length)
  expect(lane(second, other.id)).toEqual(previous)
  expect(new Set([...second.nodes,...second.edges].map(x => x.id)).size).toBe(second.nodes.length + second.edges.length)
})

test('拒绝非目标、缺少必要绑定、多 S0、容量溢出和伪造草稿，保留原图', () => {
  const g = base()
  expect(() => projectSkillPlan(g, 'alpha', goal)).toThrow('DIRECT_DRAFT_TARGET')
  for (const id of ['s2', 'policy']) {
    const bad = { ...g, nodes: g.nodes.filter(n => n.id !== id), edges: g.edges.filter(e => e.from !== id) }
    expect(() => projectSkillPlan(bad, 'robot', goal)).toThrow('DIRECT_DRAFT_TARGET')
  }
  const b = base(), extra = newCanvasNode('s0', 900, 100)
  b.nodes.push(extra)
  b.edges.find(e => e.to === 'robot')!.to = extra.id
  b.edges.push({ id: 'next', from: extra.id, to: 'robot' })
  expect(() => projectSkillPlan(b, 'robot', goal)).toThrow('DIRECT_DRAFT_TARGET')
  const big = base()
  for (let k = 0; k < 30; ++k) {
    const robot = newCanvasNode('robot', 0, 0, { entityId: 'r' + k })
    const s0 = newCanvasNode('s0', 0, 0)
    big.nodes.push(s0,robot)
    big.edges.push({id:'in'+k,from:'policy',to:s0.id},{id:'out'+k,from:s0.id,to:robot.id})
  }
  expect(() => projectSkillPlan(big, 'robot', goal)).toThrow('DIRECT_DRAFT_CAPACITY')
  const before = structuredClone(g)
  for (const p of [
    '', forward, 'globalThis.alert(1)', 'repeat(2)\n' + goal + '\nend', 'wait(1)',
    'policy(1,0,0,0);', 'policy(1e0,0,0,0)', 'policy(0.21,0,0,0)', 'policy(0,0,0,0)',
    'policy(3,0,0,0)', [stand, stand].join('\n'),
    ...['policy(1,0.3,0,0)','policy(1,0,0.19,0)','policy(1,0,0,-0.31)','policy(1,0.1,0.1,0)',
      'policy(1,0,null,0)','policy(1,Infinity,0,0)','policy(1,0,0,0,0)'].map(x => [stand,x,stand].join('\n')),
    [stand,forward,stand,forward,stand,forward,stand,forward,stand].join('\n'),
    [stand,forward,stand,forward,stand,forward,stand].join('\n').replaceAll(stand,'policy(2.5,0,0,0)'),
  ]) expect(() => projectSkillPlan(g, 'robot', p)).toThrow(/DIRECT_DRAFT/)
  expect(g).toEqual(before)
})

const cmd = { seconds: 1, vx: 0.2, vy: 0, yaw: 0 }
const stopped = { ...cmd, vx: 0 }
const tick = (x: number | null, area: number, command: CanvasCommand = cmd, targetArea = 0.2) =>
  servoStep({ x, area, command, targetArea })

test('视觉丢失、非法比例、非有限状态、越界速度返回零速，不能继承上次速度', () => {
  for (const x of [null, NaN, Infinity, -1.01, 1.01])
    expect(tick(x,0.02)).toEqual({ command: stopped, mode: 'hold' })
  for (const a of [0, -1, Infinity, 1.01, NaN]) {
    expect(tick(0,a)).toEqual({ command: stopped, mode: 'hold' })
    expect(tick(0,0.1,cmd,a)).toEqual({ command: stopped, mode: 'hold' })
  }
  for (const value of [Infinity,NaN,1.02,-1.1])
    for (const key of ['vx','vy','yaw'])
      expect(tick(0,0.01,{ ...cmd, [key]: value })).toEqual({ command: stopped, mode: 'hold' })
  expect(tick(0,0.01,{ ...cmd, seconds: NaN })).toEqual({ command: {...stopped,seconds:0.02}, mode:'hold' })
})

test('向前跟随时按图像偏差转正，接近目标只减速，已到达归零', () => {
  expect(tick(-1, 0.01)).toEqual({command:{ ...stopped, yaw:0.25 }, mode:'align'})
  expect(tick(1, 0.01)).toEqual({command:{ ...stopped, yaw:-0.25 }, mode:'align'})
  expect(tick(0, 0.01)).toEqual({command:cmd,mode:'track'})
  expect(tick(0.05,0.01).command.yaw).toBe(0)
  expect(tick(-0.1, 0.15).command.yaw).toBeGreaterThan(0)
  expect(tick(0.1, 0.15).command.yaw).toBeLessThan(0)
  expect(tick(0, 0.19).command.vx).toBeLessThan(tick(0,0.15).command.vx)
  expect(tick(0, 0.2)).toEqual({command:stopped,mode:'arrived'})
  expect(tick(-1, 0.8)).toEqual({command:stopped,mode:'arrived'})
  for (const vx of [0.01, 0.04, 0.2, 0.9]) {
    for (let i = -10; i <= 10; i++) {
      const result = tick(i / 10, 0.19, { ...cmd, vx })
      expect(result.command.vx).toBeGreaterThanOrEqual(0)
      expect(result.command.vx).toBeLessThanOrEqual(Math.min(vx,0.22))
      expect(Math.abs(result.command.yaw)).toBeLessThanOrEqual(0.25)
    }
  }
})

test('原有站稳、非前行和主动转向窗口不被覆盖，丢失目标仍停', () => {
  for (const original of [stopped,{ ...cmd, vx:-0.1 },{ ...stopped, vy:0.15 },{ ...stopped, yaw:-0.1 },
    { ...cmd, vy:0.1 },{ ...cmd, yaw:0.05 }]) {
    const command = { ...original }
    expect(tick(-0.8,0.05,command).command).toEqual(original)
    expect(tick(null,0.05,command)).toEqual({ command: stopped, mode: 'hold' })
    expect(command).toEqual(original)
  }
})

test('原有视觉跟随配置与机位完整保留，极限坐标下可生成有效节点和独立连线', () => {
  for (const edge of [100000, -100000]) {
    const input = base()
    const s2 = input.nodes.find(n => n.id === 's2')!
    s2.config.live = { camera: 'front', color: 'blue', targetArea: 0.12, interval: 5 }
    input.nodes.find(n => n.id === 's0')!.x = edge
    input.nodes.find(n => n.id === 's0')!.y = edge
    input.edges[0]!.id = 's1-plan-1'
    const result = projectSkillPlan(input, 'robot', goal)
    const parsed = lane(result)
    expect(parsed.s2?.config.live).toEqual(s2.config.live)
    expect(parsed.s2?.config.live).not.toBe(s2.config.live)
    expect(parsed.s1.every(n => Math.abs(n.x) <= 100000 && Math.abs(n.y) <= 100000)).toBeTrue()
    expect(parsed.s1.every(n => n.id !== 's1-plan-1')).toBeTrue()
    for (const n of parsed.s1)
      expect(result.nodes.every(other => n === other || Math.abs(n.x - other.x) >= 206 || Math.abs(n.y - other.y) >= 118)).toBeTrue()
  }
})
