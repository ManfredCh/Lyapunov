import { expect, test } from 'bun:test'
import { G1_TEMPLATES, g1Canvas } from '../src/g1-templates.ts'

const directions = {
  'g1-stand': [],
  'g1-forward': [[1, 0, 0]],
  'g1-shuttle': [[1, 0, 0], [-1, 0, 0]],
  'g1-turn': [[0, 0, 1]],
  'g1-sidestep': [[0, 1, 0], [0, -1, 0]],
}

test('模板 ID 固定，未知 ID 不回退到其他动作', () => {
  expect(G1_TEMPLATES.map(t => t.id)).toEqual(Object.keys(directions))
  expect(() => g1Canvas('missing')).toThrow('G1_TEMPLATE_NOT_FOUND')
})

test('实例绑定、连线和动作编辑相互隔离', () => {
  const a = g1Canvas('g1-forward', 'first')
  const b = g1Canvas('g1-forward', 'second')
  expect(a.nodes.find(n => n.kind === 'robot')!.config.entityId).toBe('first')
  a.nodes.find(n => n.kind === 's0')!.config.commands![0]!.vx = 1
  a.edges[0]!.to = 'robot'
  expect(b.nodes.find(n => n.kind === 'robot')!.config.entityId).toBe('second')
  expect(b.nodes.find(n => n.kind === 's0')!.config.commands![0]!.vx).toBe(0)
  expect(b.edges[0]!.to).toBe('s0')
  expect(g1Canvas('g1-forward').nodes.find(n => n.kind === 'robot')!.config.entityId).toBe('')
})

for (const [id, expected] of Object.entries(directions)) {
  test(id + ' 使用反馈和绑定策略，动作方向及时间符合直控约束', () => {
    const { nodes, edges } = g1Canvas(id, 'g1')
    expect(nodes.map(n => n.kind).sort()).toEqual(['policy', 'robot', 's0', 's2'])
    for (const n of nodes) expect(n.id).toBe(n.kind)
    expect(edges.map(e => [e.from, e.to])).toEqual([['s2', 's0'], ['policy', 's0'], ['s0', 'robot']])
    const config = Object.fromEntries(nodes.map(n => [n.kind, n.config]))
    expect(config.robot).toEqual({ robot: 'unitree_g1', entityId: 'g1' })
    expect(config.policy?.source).toBe('bound')
    expect(config.s2).toMatchObject({ source: 'builtin', preset: 'feedback' })
    expect(config.s2?.focus?.trim().length).toBeGreaterThan(0)
    expect(config.s0?.repeat).toBe(1)
    const commands = config.s0!.commands!
    const total = commands.reduce((sum, c) => sum + c.seconds, 0)
    expect(total >= 2.5 && total <= 5).toBe(true)
    const signs = commands.map(({ seconds, vx, vy, yaw }) => {
      expect(seconds >= 0.02 && seconds <= 10).toBe(true)
      expect([vx, vy, yaw].every(v => Math.abs(v) <= 1)).toBe(true)
      return [vx, vy, yaw].map(Math.sign)
    })
    expect(signs[0]).toEqual([0, 0, 0])
    expect(signs.at(-1)).toEqual([0, 0, 0])
    expect(signs.filter(row => row.some(Boolean))).toEqual(expected)
  })
}
