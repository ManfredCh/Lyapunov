import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Frame } from '../../lyapunov-contracts/src/types.ts'
import type { PreparedAdapter } from '../src/adapter.ts'
import { createGaitTransition } from '../src/gait-transition.ts'
import { IMPLEMENTED_POLICY_ADAPTERS } from '../src/pack-contract.ts'

const pin = IMPLEMENTED_POLICY_ADAPTERS.find(x => x.id === 'unitree-g1-12dof-v1')!
const adapter: PreparedAdapter = {
  adapter: pin.id, robot: 'unitree-g1-12dof', sourceProvider: 'github',
  sourceModelId: pin.modelId, sourceRevision: pin.revision, engine: 'mujoco',
  unit: 'rad', controlMode: 'position', frequencyHz: 50,
  observations: { type: 'STATE', shape: [47], order: [], quaternion: 'xyzw', phasePeriodS: 0.8 },
  modelPath: '', modelSourcePath: '', weightsPath: '', modelSha256: '', physicsPreserved: [], gravityCompensation: false,
  config: { simulation_dt: 0.002, control_decimation: 10 },
  jointNames: ['left', 'right'].flatMap(side =>
    ['hip_pitch', 'hip_roll', 'hip_yaw', 'knee', 'ankle_pitch', 'ankle_roll'].map(j => side + '_' + j + '_joint')),
}

function frame(i: number, forward = 0.2, yaw = 0): Frame {
  return {
    worldId: 'w', generation: 1, frameId: String(i), simTime: i * 0.02, stepIndex: i * 10,
    entities: [{ entityId: 'g1',
      transform: { position: [0, 0, 0.77], scale: [1, 1, 1], quaternion: [0, 0, Math.sin(yaw/2), Math.cos(yaw/2)] },
      sensors: { freeBase: { linearVelocityWorldMps: [Math.cos(yaw)*forward, Math.sin(yaw)*forward, 0] } } }],
  }
}
const reverse = Object.freeze({ vx: -0.2, vy: 0, yaw: 0, seconds: 1.2 })
const base: number[] = Array(12).fill(0)

test('仅匹配登记版本的 50 Hz G1 关节与位置控制', () => {
  for (const overrides of [{sourceRevision:'wrong'}, {sourceProvider:'packs' as const}, {engine:'isaac'},
    {jointNames:adapter.jointNames.slice().reverse()}, {frequencyHz:100}, {unit:'deg'}, {robot:'go1'}]) {
    assert.equal(createGaitTransition({...adapter, ...overrides}), undefined)
  }
})

test('仅在新动作已测到机身前冲时启动，静止、同向、转弯、过短、横移和缺测均绕开', () => {
  const apply = createGaitTransition(adapter)!
  for (const v of [-0.2, 0, 0.08, 0.5, NaN])
    assert.equal(createGaitTransition(adapter)!(frame(0,v),'g1',reverse,base,0), undefined)
  for (const overrides of [{vx:0.2}, {vx:-0.23}, {vx:-0.02}, {vy:0.1}, {seconds:0.2}, {yaw:0.2}])
    assert.equal(createGaitTransition(adapter)!(frame(0),'g1',{...reverse,...overrides},base,0), undefined)
  assert.equal(apply(frame(0),'missing',reverse,base,0), undefined)
  assert.equal(apply(frame(1),'g1',reverse,base,0), undefined)
  assert.ok(apply(frame(2),'g1',reverse,base,1))
  assert.equal(apply(frame(3),'g1',{...reverse,vx:0},base,1), undefined)
  assert.equal(apply(frame(4),'g1',reverse,base,1), undefined)
})

test('按实际机身方向与相位分配偏置，限制关节幅度，23 拍内退出且不修改源目标', () => {
  const apply = createGaitTransition(adapter)!
  for (let i = 0; i < 23; i++) {
    const adjusted = apply(frame(i,0.2,Math.PI/2),'g1',reverse,base,0)
    assert.ok(adjusted)
    const { targets, trace } = adjusted
    assert.equal(trace.cycle, i)
    assert.ok(Math.abs(trace.forwardMps-0.2) < 1e-8)
    if (i === 10) assert.ok(targets[4]! > targets[10]!)
    for (let j = 0; j < 12; j++) {
      if (j === 0 || j === 6) assert.ok(targets[j]! >= -0.031 && targets[j]! < 0)
      else if (j === 4 || j === 10) assert.ok(targets[j]! <= 0.163 && targets[j]! > 0)
      else assert.equal(targets[j],0)
    }
    assert.deepEqual(trace.offsetsRad, [0,4,6,10].map(j => targets[j]))
    assert.deepEqual(base, Array(12).fill(0))
  }
  assert.equal(apply(frame(23),'g1',reverse,base,0),undefined)
  assert.equal(apply(frame(40),'g1',reverse,base,0),undefined)
})

test('反向后撤销修正，限位附近不越界，异常姿态不继续助力', () => {
  const apply = createGaitTransition(adapter)!
  const near = base.slice()
  near[0] = -2.529
  near[4] = 0.522
  const first = apply(frame(0),'g1',reverse,near,0)!
  assert.equal(first.targets[0], -2.53)
  assert.equal(first.targets[4], 0.523)
  for (let i = 1; i < 8; i++) apply(frame(i,-0.2),'g1',reverse,base,0)
  assert.equal(apply(frame(8),'g1',reverse,base,0),undefined)
  const tilted = frame(9)
  tilted.entities[0]!.transform.quaternion = [0,Math.sin(0.15),0,Math.cos(0.15)]
  assert.equal(apply(tilted,'g1',reverse,base,1),undefined)
})

test('复合动作与前序侧移的实际策略相位保持同步，不更改物理时间', () => {
  const normal = createGaitTransition(adapter)!, shifted = createGaitTransition(adapter)!
  normal(frame(0),'g1',{...reverse,vx:0,vy:0.12},base,0)
  shifted(frame(0),'g1',{...reverse,vx:0,vy:0.12},base,0,0.5)
  const input = frame(10)
  const a = normal(input,'g1',reverse,base,1)!
  const b = shifted(input,'g1',reverse,base,1,0.5)!
  assert.equal(a.trace.phase, 0.25)
  assert.equal(b.trace.phase, 0.75)
  assert.equal(a.targets[4], b.targets[10])
  assert.equal(a.targets[10], b.targets[4])
  assert.equal(input.simTime, 0.2)
  assert.equal(input.stepIndex, 100)
})
