import { expect, test } from 'bun:test'
import { canConnect, compileCanvas, newCanvasNode, s1Commands } from '../src/canvas-compiler.ts'
import type { CanvasConfig, CanvasKind, CanvasNode, ControlCanvas } from '../src/control-canvas.ts'

const node = (kind: CanvasKind, config?: CanvasConfig) => newCanvasNode(kind, 0, 0, config)
function graph(nodes: CanvasNode[], links: [CanvasNode, CanvasNode][]): ControlCanvas {
  return {
    version: 1,
    name: '控制预览',
    nodes,
    edges: links.map(([a, b], i) => ({ id: String(i), from: a.id, to: b.id })),
  }
}

test('双机器人共享策略与 S2，顺序由连线决定，同一来源去重', () => {
  const a = node('robot', { entityId: 'a' }),
    b = node('robot', { entityId: 'b' })
  const first = node('s0', { program: 'wait(0.5)' }),
    next = node('s0', { repeat: 2 }),
    other = node('s0')
  const policy = node('policy'),
    s2 = node('s2'),
    wam = node('wam'),
    vla = node('vla')
  const canvas = graph(
    [next, a, b, other, first, policy, s2, vla, wam],
    [
      [first, next],
      [next, a],
      [other, b],
      [policy, first],
      [policy, next],
      [policy, other],
      [s2, next],
      [s2, other],
      [vla, s2],
      [wam, s2],
    ],
  )
  const before = structuredClone(canvas)
  const result = compileCanvas(canvas)
  expect(result.issues).toEqual([])
  expect(result.lanes).toHaveLength(2)
  expect(result.lanes[0]).toMatchObject({
    robot: a,
    s0: [first, next],
    policy,
    s2,
    vla,
    wam,
    steps: 3,
    durationS: 2.5,
    program: 'wait(0.5)\npolicy(1,0.2,0,0)\npolicy(1,0.2,0,0)',
  })
  expect(result.lanes[1]).toMatchObject({ robot: b, s0: [other], steps: 1, durationS: 1 })
  expect(canvas).toEqual(before)
  b.config.entityId = 'a'
  expect(compileCanvas(canvas).issues[0]?.code).toBe('DUPLICATE_ROBOT')
})

test('连接预检允许未完成链，拒绝非法边、重复、缺端、环路与跨机分叉', () => {
  const a = node('s0'),
    b = node('s0'),
    r = node('robot'),
    p = node('policy')
  const canvas = graph([a, b, r, p], [[a, b]])
  expect(canConnect(canvas, b.id, r.id)).toBeTrue()
  for (const [from, to] of [
    [r, a],
    [a, b],
    [b, a],
    [a, r],
    [a, a],
    [p, r],
    [node('s0'), b],
  ]) {
    expect(canConnect(canvas, from.id, to.id)).toBeFalse()
    const bad = graph(canvas.nodes, [
      [a, b],
      [from, to],
    ])
    expect(compileCanvas(bad).issues.length).toBeGreaterThan(0)
  }
  expect(
    compileCanvas(
      graph(
        [a, b],
        [
          [a, b],
          [b, a],
        ],
      ),
    ).issues[0]?.code,
  ).toBe('CYCLE')
  expect(compileCanvas(canvas).issues.some((i) => i.code === 'ORPHAN')).toBeTrue()
})

test('手写程序优先，关节指令仅预览，断开模型来源时拒绝编译', () => {
  const robot = node('robot'),
    s0 = node('s0', { program: 'move("肘",0)\nrepeat(2)\nvla(1)\nend' })
  const vla = node('vla')
  const canvas = graph([robot, s0], [[s0, robot]])
  expect(compileCanvas(canvas).issues[0]?.code).toBe('DIRECT_VLA_NOT_BOUND')
  expect(
    compileCanvas(
      graph(
        [...canvas.nodes, vla],
        [
          [vla, s0],
          [s0, robot],
        ],
      ),
    ).lanes[0],
  ).toMatchObject({ steps: 3, durationS: 2 })
  s0.config.program = ''
  expect(compileCanvas(canvas).issues[0]?.code).toBe('DIRECT_POLICY_NOT_BOUND')
})

test('拒绝超预算、越界参数、任意脚本和不完整循环', () => {
  const robot = node('robot'),
    p = node('policy'),
    s0 = node('s0')
  const canvas = graph(
    [robot, p, s0],
    [
      [p, s0],
      [s0, robot],
    ],
  )
  const bad: CanvasConfig[] = [
    { program: 'globalThis.alert(1)' },
    { program: 'repeat(2)\nhome()' },
    { program: 'wait(1)', repeat: 9 },
    { program: 'wait(1)', repeat: 0 },
    { program: 'wait(1)\n'.repeat(33) },
    { program: 'policy(10,0,0,0)\n'.repeat(10) },
    { program: 'home()\n#' + 'a'.repeat(4096) },
    { commands: [{ seconds: 0.01, vx: 0, vy: 0, yaw: 0 }] },
    { commands: [{ seconds: 1, vx: NaN, vy: 0, yaw: 0 }] },
    { commands: [{ seconds: 1, vx: 0, vy: 0, yaw: -2 }] },
  ]
  for (const config of bad) {
    s0.config = config
    const result = compileCanvas(canvas)
    expect(result.lanes).toEqual([])
    expect(result.issues.length).toBeGreaterThan(0)
  }
})

test('不同段共享预算，不能通过拆段绕过步数和时长限制', () => {
  const robot = node('robot'),
    p = node('policy')
  const a = node('s0', { program: 'policy(10,0,0,0)', repeat: 8 })
  const b = node('s0', { program: 'wait(5)', repeat: 2 })
  const canvas = graph(
    [a, b, robot, p],
    [
      [p, a],
      [a, b],
      [b, robot],
    ],
  )
  expect(compileCanvas(canvas).lanes[0]?.durationS).toBe(90)
  b.config.repeat = 3
  expect(compileCanvas(canvas).issues[0]?.code).toBe('DIRECT_TIME_LIMIT')
  a.config.program = 'home()\nhome()\nhome()\nhome()'
  expect(compileCanvas(canvas).issues[0]?.code).toBe('DIRECT_STEP_LIMIT')
  const other = node('policy')
  canvas.nodes.push(other)
  expect(canConnect(canvas, other.id, b.id)).toBeFalse()
})

test('S1 由预设创建独立窗口，编辑后只读取画布动作，默认站稳且不发起运动', () => {
  const stand = node('s1')
  expect(stand.config).toEqual({ preset: 'stand', repeat: 1, commands: [{ seconds: 1, vx: 0, vy: 0, yaw: 0 }] })
  expect(s1Commands('custom')).toEqual(stand.config.commands!)
  expect(() => s1Commands('unknown')).toThrow('INVALID_SKILL')
  const first = node('s1', { preset: 'forward' }), next = node('s1', { preset: 'forward' })
  first.config.commands![1]!.vx = 0.16
  expect(next.config.commands![1]!.vx).toBe(0.2)
  const r = node('robot'), p = node('policy'), s0 = node('s0', { program: 'wait(0.3)' })
  const edit = graph([r,p,s0,first], [[first,s0],[p,s0],[s0,r]])
  expect(compileCanvas(edit).lanes[0]?.program).toBe('policy(0.8,0,0,0)\npolicy(2,0.16,0,0)\npolicy(1,0,0,0)\nwait(0.3)')
})

test('S2、多个 S1、多个 S0 顺序由连线决定，策略、WAM 和 VLA 沿用同一绑定', () => {
  const r = node('robot', { entityId: 'g1' }), p = node('policy'), s2 = node('s2')
  const vla = node('vla'), wam = node('wam')
  const a = node('s1', { preset: 'turn', repeat: 2 }), b = node('s1', { preset: 'sidestep' })
  const c = node('s0', { program: 'policy(0.5,0,0,0)' }), d = node('s0', { program: 'wait(0.1)' })
  const draft = graph([d,b,s2,c,p,r,a,wam,vla], [[b,c],[p,d],[c,d],[d,r],[a,b],[wam,s2],[vla,s2]])
  expect(canConnect(draft,s2.id,a.id)).toBeTrue()
  draft.edges.push({ id: 'top', from: s2.id, to: a.id })
  const before = structuredClone(draft)
  const result = compileCanvas(draft)
  expect(result.issues).toEqual([])
  const lane = result.lanes[0]!
  expect(lane).toMatchObject({ robot:r, policy:p, s2, wam, vla, s1:[a,b], s0:[c,d], steps:11 })
  expect(lane.durationS).toBeCloseTo(11.2)
  const turn = ['policy(0.8,0,0,0)', 'policy(2,0,0,0.25)', 'policy(1,0,0,0)']
  expect(lane.program.split('\n')).toEqual([
    ...turn, ...turn, 'policy(0.8,0,0,0)', 'policy(1.2,0,0.16,0)', 'policy(1,0,0,0)',
    'policy(0.5,0,0,0)', 'wait(0.1)',
  ])
  expect(draft).toEqual(before)
})

test('S1 拒绝环路、分叉、合流、绕过技能和未绑定策略，多机器人仍可共享上游', () => {
  const a = node('s1'), b = node('s1'), c = node('s0'), d = node('s0'), s = node('s2')
  const r = node('robot', { entityId:'first' }), other = node('robot', { entityId:'second' }), p = node('policy')
  const nodes = [a,b,c,d,s,r,other,p]
  const chain = graph(nodes, [[s,a],[a,c],[c,r],[s,b],[b,d],[d,other],[p,c],[p,d]])
  const result = compileCanvas(chain)
  expect(result.issues).toEqual([])
  expect(result.lanes.map(l => [l.robot.config.entityId,l.s1[0]!.id])).toEqual([['first',a.id],['second',b.id]])
  const unbound = graph([a,c,r], [[a,c],[c,r]])
  expect(compileCanvas(unbound).issues[0]).toMatchObject({code:'DIRECT_POLICY_NOT_BOUND',nodeId:a.id})
  const open = graph(nodes, [[a,b],[b,c],[c,d],[d,r]])
  for (const [from,to] of [[a,a],[a,d],[b,r],[s,b],[s,c],[s,d],[d,a],[p,b]] as const)
    expect(canConnect(open,from.id,to.id)).toBeFalse()
  expect(canConnect(open,s.id,a.id)).toBeTrue()
  const cycle = graph([a,b], [[a,b],[b,a]])
  expect(compileCanvas(cycle).issues[0]?.code).toBe('CYCLE')
  expect(canConnect(graph([a,b],[[a,b]]),b.id,a.id)).toBeFalse()
  expect(compileCanvas(graph([a],[])).issues.some(i => i.code === 'ORPHAN')).toBeTrue()
  expect(canConnect(graph([a,b,c], [[a,c]]),b.id,c.id)).toBeFalse()
  expect(canConnect(graph([a,b,c,d], [[c,d]]),a.id,d.id)).toBeFalse()
  expect(canConnect(graph([a,b,c,d], [[a,d]]),c.id,d.id)).toBeFalse()
})

test('S1 与 S0 共用步数和时长预算，拒绝伪造预设、脚本、越界和不整周期窗口', () => {
  const a = node('s1'), p = node('policy'), b = node('s0', {program:'policy(10,0,0,0)' }), r = node('robot')
  const g = graph([a,p,b,r], [[a,b],[b,r],[p,b]])
  const cmd = { seconds: 10, vx: 0, vy: 0, yaw: 0 }
  a.config = { commands: [cmd], repeat:8 }
  expect(compileCanvas(g).lanes[0]?.durationS).toBe(90)
  b.config.repeat = 2
  expect(compileCanvas(g).issues[0]?.code).toBe('DIRECT_TIME_LIMIT')
  b.config = { program:'wait(1)' }
  a.config = { commands: Array(4).fill({...cmd,seconds:0.2}), repeat:8 }
  expect(compileCanvas(g).issues[0]?.code).toBe('DIRECT_STEP_LIMIT')
  for (const value of [
    { preset:'source.py', commands:[cmd] }, {commands:[cmd],program:'home()'}, {commands:[]},
    {commands:[cmd], repeat:0}, {commands:[cmd], repeat:9}, {commands:[cmd], repeat:1.5},
    {commands:[{ ...cmd, seconds: 0.025 }]}, {commands:[{ ...cmd, seconds:10.02 }]},
    {commands:[{ ...cmd, vx:1.01 }]}, {commands:[{ ...cmd, yaw:NaN }]},
    {commands:[{ ...cmd, vy:Infinity }]},
  ]) {
    a.config = value
    const result = compileCanvas(g)
    expect(result.lanes).toEqual([])
    expect(result.issues[0]?.nodeId).toBe(a.id)
  }
})
