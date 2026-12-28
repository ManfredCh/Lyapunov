import { expect, test } from 'bun:test'
import type { ContactObservation, Frame } from '../../lyapunov-contracts/src/types.ts'
import { lateralPhaseOffset } from '../src/gait-balance.ts'

const left = { vx: 0, vy: 0.12, yaw: 0 }
function observation(heading = 0, speed = -0.128, bias = -0.044): Frame {
  const rotate = (v: number) => [-v * Math.sin(heading), v * Math.cos(heading), 0] as [number,number,number]
  return {
    worldId:'world', frameId:'frame', generation:1, stepIndex:3300, simTime:6.6, executionMode:'physical-contact',
    entities:[{
      entityId: 'g1',
      transform: { position:[0,0,0.776], quaternion:[0,0,Math.sin(heading/2),Math.cos(heading/2)], scale:[1,1,1] },
      sensors: { freeBase: { linearVelocityWorldMps: rotate(speed) } },
    }],
    contacts:[{
      geom1:'floor', geom2:'g1/foot', sourceStep:3300, positionM:rotate(bias), normal:[0,0,1], forceN:[300,0,0],
    }],
  }
}
function offset(f: Frame) { return lateralPhaseOffset(f, 'g1', 0, left) }

test('机体相对速度和当步支撑面一致时选择右支撑起步，不修改帧或命令', () => {
  for (const yaw of [0, 0.3, Math.PI/2, -Math.PI/2, Math.PI]) {
    const f = observation(yaw)
    const before = structuredClone({ f, left })
    expect(lateralPhaseOffset(f, 'g1', yaw, left)).toBe(0.5)
    expect({ f, left }).toEqual(before)
  }
})

test('使用压力加权中心，支持交换顺序后的接触法线', () => {
  const f = observation(0, -0.128, -0.09)
  const right = f.contacts![0]!
  Object.assign(right, { geom1:'g1/ankle', geom2:'ground', normal:[0,0,-1], forceN:[379,0,0] })
  const other = { ...right, positionM:[0,0.04,0], forceN:[197,0,0] } satisfies ContactObservation
  f.contacts!.push(other)
  expect(offset(f)).toBe(0.5)
  other.forceN[0] = 750
  expect(offset(f)).toBe(0)
})

test('不同实体、旧帧、侧碰、自碰、疲弱接触、辅助写回和缺失传感器一律不换相', () => {
  for (const patch of [
    {geom2:'g13/foot'}, {geom1:'g1/leg'}, {sourceStep:3299}, {sourceStep:undefined}, {persistent:true},
    {positionM:[0,-0.08,0.7]}, {normal:[1,0,0]}, {normal:undefined}, {forceN:[90,0,0]}, {forceN:[NaN,0,0]},
  ]) {
    const f = observation()
    Object.assign(f.contacts![0]!, patch)
    expect(offset(f)).toBe(0)
  }
  expect(offset({...observation(), executionMode:'assisted-teleport'})).toBe(0)
  expect(offset({...observation(), contacts:undefined})).toBe(0)
  expect(offset({...observation(), entities:[]})).toBe(0)
  expect(offset(observation(0, NaN))).toBe(0)
})

test('速度顺向、无侧移趋势、支撑反侧或非纯左移时使用原始相位', () => {
  expect(offset(observation(0,0.1))).toBe(0)
  expect(offset(observation(0,-0.02))).toBe(0)
  expect(offset(observation(0,-0.12,0.01))).toBe(0)
  for (const changed of [{vx:0.1},{yaw:0.1},{vy:-0.12},{vy:0},{vy:0.2}])
    expect(lateralPhaseOffset(observation(), 'g1', 0, {...left,...changed})).toBe(0)
})
