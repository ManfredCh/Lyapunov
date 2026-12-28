import { expect, test } from 'bun:test'
import { createSupervisor, validateSupervisor } from '../src/canvas-supervisor'
import { G1_TEMPLATES } from '../src/g1-templates'

const command = { seconds: 1, vx: 0.4, vy: 0, yaw: 0 }
const idle = { ...command, vx: 0 }
const sample = {
  command, elapsed: 0, dt: 0.02, segment: 0, position: [1, 2, 3] as [number, number, number], yaw: 0, tilt: 0,
}
const builtin = { source: 'builtin', preset: 'feedback', focus: '前进' } as const
const github = (preset: string) => ({ source: 'github' as const, preset, focus: '跟踪' })
const custom = (settings: string) => ({ source: 'custom' as const, settings, focus: '调速' })

test('逐周期航向反馈取最短角差，切换动作段时重新取向', () => {
  const s = createSupervisor(builtin)
  s.step({ ...sample, yaw: Math.PI - 0.1 })
  expect(s.step({ ...sample, elapsed: 0.02, yaw: -Math.PI + 0.1 }).command.yaw).toBeCloseTo(-0.07, 8)
  expect(s.step({ ...sample, elapsed: 0.04, segment: 1 }).command).toEqual(command)
  expect(createSupervisor(builtin).step(sample).command).toEqual(command)
})

test('按模拟周期积分期望转向，纠偏不反转指令', () => {
  const s = createSupervisor(builtin)
  const turn = { ...sample, command: { ...idle, yaw: -0.3 }, dt: 0.1 }
  s.step(turn)
  expect(s.step({ ...turn, elapsed: 0.1 }).command.yaw).toBeCloseTo(-0.3105, 8)
  expect(s.step({ ...turn, elapsed: 0.2, yaw: -2 }).command.yaw).toBe(0)
})

test('MiniSkydive 的平面速度增量按物理时间限幅', () => {
  for (const dt of [0.01, 0.02, 0.05]) {
    const s = createSupervisor(github('miniskydive'))
    for (let i = 0; i < Math.round(0.2 / dt); ++i) {
      const c = s.step({ ...sample, command: { ...command, vx: -0.3, vy: 0.4 }, dt, elapsed: i * dt }).command
      expect(c.vx).toBeCloseTo(-0.6 * 0.55 * (i + 1) * dt, 8)
      expect(c.vy).toBeCloseTo(0.8 * 0.55 * (i + 1) * dt, 8)
    }
  }
})

test('OpenSkydive 每 200 ms 采样纠偏，其间仍能立即停车', () => {
  const s = createSupervisor(github('openskydive'))
  s.step(sample)
  expect(s.step({ ...sample, elapsed: 0.19, yaw: 0.4 }).command.yaw).toBe(0)
  expect(s.step({ ...sample, elapsed: 0.2, yaw: 0.4 }).command.yaw).toBeCloseTo(-0.14)
  expect(s.step({ ...sample, elapsed: 0.21, command: idle }).command).toEqual(idle)
})

test('自定义 S2 以向量模长限速，零缩放停止全部动作', () => {
  const input = { ...sample, command: { ...command, vx: -0.6, vy: 0.8, yaw: -1 } }
  const s = createSupervisor(custom('{"speedScale":0.8,"maxSpeed":0.4,"maxYaw":0.5,"headingGain":0.35}'))
  const c = s.step(input).command
  expect(c.vx).toBeCloseTo(-0.24)
  expect(c.vy).toBeCloseTo(0.32)
  expect(c.yaw).toBe(-0.5)
  expect(createSupervisor(custom('{"speedScale":0}')).step(input).command).toEqual(idle)
})

test('WAM 按执行后的速度在世界坐标预测含侧移的弧线', () => {
  const s = createSupervisor(undefined, custom('{"horizonS":1,"maxTravelM":0.5,"maxYawRad":0.5}'))
  const result = s.step({ ...sample, yaw: Math.PI / 2, command: { ...idle, vy: 1, yaw: -1 } })
  expect(result.command).toEqual({ ...idle, vy: 0.5, yaw: -0.5 })
  expect(result.prediction!.x).toBeCloseTo(1 - Math.sin(0.5), 8)
  expect(result.prediction!.y).toBeCloseTo(3 - Math.cos(0.5), 8)
  expect(result.prediction!.yaw).toBeCloseTo(Math.PI / 2 - 0.5, 8)
  expect(createSupervisor(undefined, { source: 'builtin' }).step(sample).prediction).toEqual({ x: 1.2, y: 2, yaw: 0 })
  expect(createSupervisor().step(sample)).toEqual({ command })
})

test('所有 G1 模板保留每段的方向与停车语义', () => {
  for (const spec of [builtin, github('miniskydive'), github('openskydive')]) {
    for (const { canvas } of G1_TEMPLATES) {
      const s = createSupervisor(spec, { source: 'builtin' })
      const commands = canvas.nodes.find(n => n.kind === 's0')!.config.commands!
      commands.forEach((cmd, segment) => {
        const result = s.step({ ...sample, command: cmd, segment, elapsed: segment })
        expect(result.stopReason).toBeUndefined()
        for (const key of ['vx', 'vy', 'yaw'] as const) expect(Math.sign(result.command[key])).toBe(Math.sign(cmd[key]))
      })
    }
  }
})

test('拒绝未知来源、混用预设、越界值、嵌套对象及可执行文本', () => {
  for (const text of ['{}', 'null', '[]', 'alert(1)', '{"__proto__":1}', '{"maxSpeed":{}}', '{"speedScale":"1"}',
    '{"headingGain":1e999}', '{"maxSpeed":0}', '{"speedScale":1.1}', '{"maxYaw":-1}', '{"headingGain":2.1}'])
    expect(() => validateSupervisor(custom(text))).toThrow('S2')
  for (const text of ['{"horizonS":0}', '{"maxTravelM":-1}', '{"maxYawRad":2.01}', '{"maxSpeed":1}'])
    expect(() => validateSupervisor(undefined, custom(text))).toThrow('WAM')
  expect(() => createSupervisor(github('feedback'))).toThrow('S2')
  expect(() => createSupervisor({ ...builtin, settings: '{}' })).toThrow('S2')
  expect(() => createSupervisor(undefined, { source: 'bound' })).toThrow('WAM')
})

test('异常观测、时钟与命令立即停车并锁存', () => {
  for (const fault of [{ dt: 0 }, { elapsed: 0 }, { elapsed: NaN }, { segment: -1 }, { tilt: 0.9 },
    { yaw: Infinity }, { position: [1, NaN, 0] as [number, number, number] },
    { command: { ...command, seconds: -1 } }, { command: { ...command, vx: 1.1 } }]) {
    const s = createSupervisor(builtin)
    s.step(sample)
    const result = s.step({ ...sample, elapsed: 0.1, ...fault })
    expect(result.stopReason).toBeTruthy()
    expect(result.command).toMatchObject({ vx: 0, vy: 0, yaw: 0 })
    expect(s.step({ ...sample, elapsed: 1 })).toEqual(result)
  }
})

const slow = { signal: 'tilt', op: 'gt', value: 0.2, action: 'slow' }
const withRules = (...rules: unknown[]) => custom(JSON.stringify({ rules }))

test('S2 逐周期执行首条匹配，严格大于，默认减半，限幅后再同比例减速', () => {
  const s = createSupervisor(withRules(slow, { ...slow, action: 'stop' }))
  expect(s.step({ ...sample, tilt: 0.2 }).command).toEqual(command)
  const reduced = s.step({ ...sample, tilt: 0.21, elapsed: 0.1 })
  expect(reduced.stopReason).toBeUndefined()
  expect(reduced.command.vx).toBe(0.2)
  expect(s.step({ ...sample, tilt: 0.8, elapsed: 0.2 }).stopReason).toContain('倾角')
  const combined = createSupervisor(custom(JSON.stringify({ maxYaw: 0.4, rules: [{ ...slow, scale: 0.25 }] })),
    custom('{"maxTravelM":0.1}'))
  const result = combined.step({ ...sample, tilt: 0.3, command: { ...command, vx: -0.6, vy: 0.8, yaw: -1 } })
  expect(result.command.vx).toBeCloseTo(-0.03, 8)
  expect(result.command.vy).toBeCloseTo(0.04, 8)
  expect(result.command.yaw).toBeCloseTo(-0.1, 8)
  expect(result.prediction!.yaw).toBeCloseTo(-0.05, 8)
})

test('S2 hold 只在当前周期停车，暂停期间不积累期望转向', () => {
  const s = createSupervisor(withRules({ signal: 'elapsed', op: 'lt', value: 0.02, action: 'hold' }), { source: 'builtin' })
  const turn = { ...sample, command: { ...command, yaw: -0.2 } }
  expect(s.step(turn)).toEqual({ command: idle, prediction: { x: 1, y: 2, yaw: 0 } })
  expect(s.step({ ...turn, elapsed: 0.02 }).command).toEqual(turn.command)
})

test('S2 headingError 使用有符号最短角差，height 取 Z，stop 锁存条件和规则编号', () => {
  const s = createSupervisor(withRules(
    { signal: 'headingError', op: 'lt', value: -0.1, action: 'hold' },
    { signal: 'height', op: 'lt', value: 0.45, action: 'stop' },
  ))
  s.step({ ...sample, yaw: Math.PI - 0.1 })
  expect(s.step({ ...sample, elapsed: 0.02, yaw: -Math.PI + 0.1 }).command).toEqual(idle)
  const stopped = s.step({ ...sample, elapsed: 0.04, yaw: Math.PI - 0.1, position: [1, 2, 0.4] })
  expect(stopped.stopReason).toContain('第 2 项')
  expect(stopped.stopReason).toContain('height < 0.45')
  expect(s.step({ ...sample, elapsed: 0.06 })).toEqual(stopped)
})

test('S2 仅允许 1–8 条白名单规则，WAM 不接受规则', () => {
  validateSupervisor(withRules(...Array(8).fill(slow)))
  for (const rule of [null, [], {}, { ...slow, signal: '__proto__' }, { ...slow, op: 'gte' },
    { ...slow, action: 'eval' }, { ...slow, url: 'x' }, { ...slow, value: '0' }, { ...slow, scale: 0 },
    { ...slow, scale: 1 }, { ...slow, scale: -1 }, { ...slow, scale: '0.1' }, { ...slow, action: 'hold', scale: 0.5 }])
    expect(() => validateSupervisor(withRules(rule))).toThrow('S2')
  for (const config of [withRules(), withRules(...Array(9).fill(slow)), custom('{"rules":null}'),
    custom('{"rules":[{"signal":"height","op":"lt","value":1e999,"action":"stop"}]}')])
    expect(() => createSupervisor(config)).toThrow('S2')
  expect(() => createSupervisor(undefined, withRules(slow))).toThrow('WAM')
})

test('自定义 WAM 时域与逐微步积分的世界坐标运动一致，长时域触发行程与转角限制', () => {
  for (const horizonS of [0.02, 0.25, 0.75, 2]) {
    const s = createSupervisor(undefined, custom(JSON.stringify({ horizonS, maxTravelM: 0.3, maxYawRad: 0.4 })))
    const result = s.step({ ...sample, yaw: 0.7, command: { seconds: 2, vx: -0.6, vy: 0.8, yaw: -0.75 } })
    const { vx, vy, yaw: rate } = result.command
    expect(Math.hypot(vx, vy) * horizonS).toBeCloseTo(Math.min(horizonS, 0.3), 9)
    expect(rate * horizonS).toBeCloseTo(-Math.min(horizonS * 0.75, 0.4), 9)
    let x = 1, y = 2, yaw = 0.7
    const dt = horizonS / 10000
    for (let i = 0; i < 10000; i++) {
      x += (vx * Math.cos(yaw) - vy * Math.sin(yaw)) * dt
      y += (vx * Math.sin(yaw) + vy * Math.cos(yaw)) * dt
      yaw += rate * dt
    }
    expect(result.prediction!.x).toBeCloseTo(x, 4)
    expect(result.prediction!.y).toBeCloseTo(y, 4)
    expect(result.prediction!.yaw).toBeCloseTo(yaw, 9)
  }
})

test('自定义控制不允许重复字段和转义后同名的规则字段', () => {
  expect(() => validateSupervisor(custom('{"speedScale":0.3,"speedScale":1}'))).toThrow()
  expect(() => validateSupervisor(custom('{"rules":[{"signal":"height","value":0.3,"op":"lt","action":"hold","\\u0061ction":"stop"}]}'))).toThrow()
  expect(() => validateSupervisor(undefined, custom('{"horizonS":1,"horizonS":2}'))).toThrow()
})
