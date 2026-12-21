/** Windows 工作台验收。仅供固定基座 Panda 和轴对齐 5 cm 静态方块场景使用。
 * 通过同一 DSH 会话的 motion_path 和 robot_move 完成执行。模型快照只供规划器使用。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { Frame, MotionPlan, WorldHandle } from '../packages/lyapunov-contracts/src/types.ts'

const directCheck = `
import json, mujoco as mj, numpy as np, sys
r = json.load(sys.stdin.buffer)
m = mj.MjModel.from_xml_string(r['xml'])
d = mj.MjData(m)
for name, q in r['fixedJoints'].items():
    d.joint(name).qpos[0] = q
for name, q in zip(r['jointNames'], np.mean([r['startPositions'], r['goalPositions']], axis=0)):
    d.joint(name).qpos[0] = q
mj.mj_forward(m, d)
print(json.dumps([float(c.dist) for c in d.contact if m.geom('block').id in c.geom and c.dist < 0]))
`

export async function verifyWindowsTrajectory(
  command: <T>(name: string, input: unknown) => Promise<T>,
  world: WorldHandle,
  python: string,
  workspace: string,
) {
  assert.equal(world.engineId, 'mujoco')
  const { worldId, worldGeneration: expectedGeneration } = world
  const observe = () => command<Frame>('robot_state', { worldId })
  const before = await observe()
  const arm = before.entities.find(e => e.entityId === 'panda')!
  const block = before.entities.find(e => e.entityId === 'block')!
  const jointNames = Array.from({ length: 7 }, (_, i) => 'joint' + (i + 1))
  const fingers = ['finger_joint1', 'finger_joint2']
  const positions = (frame: Frame) => {
    const joints = frame.entities.find(e => e.entityId === 'panda')!.joints!
    assert.deepEqual(joints.names, [...jointNames, ...fingers])
    return joints.positions.slice(0, 7)
  }
  const startPositions = positions(before)
  const goalPositions = [1.3, ...startPositions.slice(1)]
  const fixedJoints = Object.fromEntries(fingers.map((name, i) => [name, arm.joints!.positions[7 + i]]))
  assert(Math.abs(startPositions[0]!) < .001 && fingers.every(n => Math.abs(fixedJoints[n]! - .03) < .0001))
  const model = resolve(import.meta.dirname, '../materials/robots/franka_panda/franka_emika_panda/panda.xml')
  const template = await readFile(model, 'utf8')
  const pos = block.transform.position.map((q, i) => q - arm.transform.position[i]!).join(' ')
  const xml = (half: number) => template.replace('<worldbody>', `<worldbody>
    <geom type="plane" size="0 0 .1" pos="0 0 ${-arm.transform.position[2]}"/>
    <geom name="block" type="box" size="${half} ${half} ${half}" pos="${pos}"/>`)
  const vectors = { jointNames, startPositions, goalPositions, fixedJoints }
  const dir = await mkdtemp(join(workspace, 'panda-plan-'))
  const durationS = 12
  const tolerance = .02
  const modelPath = join(dir, 'panda.xml')
  let result
  let directMidpointDistancesM: number[]
  try {
    // 快照保持原件的相对网格布局，避免向原生文件接口传入本机中文绝对路径。
    await cp(join(dirname(model), 'assets'), join(dir, 'assets'), { recursive: true })
    const direct = spawnSync(python, ['-c', directCheck], {
      cwd: dir, input: JSON.stringify({ xml: xml(.025), ...vectors }), timeout: 15000, encoding: 'utf8',
    })
    assert.equal(direct.status, 0, direct.stderr)
    directMidpointDistancesM = JSON.parse(direct.stdout)
    assert(directMidpointDistancesM.length > 0, '直线对照未命中障碍')
    // 为执行器跟踪误差留出 30 mm，实际场景与直线对照均保留原尺寸。
    await writeFile(modelPath, xml(.055))
    const response = await command<{ result: string }>('motion_path', {
      ...vectors, modelPath, entityId: 'panda', modelVersion: String(world.appliedSceneRevision),
      expectedGeneration, collisionContextVersion: String(expectedGeneration),
      durationS, minPoints: 200, timeoutS: 5, resolutionFraction: .0002, contactToleranceM: 0,
    })
    result = JSON.parse(response.result)
    assert.equal(result.provider, 'ompl')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  assert.equal(result.noSolution, false, result.reason)
  const plan: MotionPlan = result.plan
  assert.deepEqual(plan.jointNames, jointNames)
  assert.deepEqual(plan.points[0]?.positions, startPositions)
  assert.deepEqual(plan.points.at(-1)?.positions, goalPositions)
  const monitor = <T>(request: object) => command<T>('sim_evaluation', {
    worldId, request: { expectedGeneration, ...request },
  })
  await monitor({ kind: 'monitor-start', robotId: 'panda', targetId: 'block',
    limits: { graspForceN: 1, otherForceN: 1, jointSpeedRps: 2 } })
  let receipt, stats
  try {
    receipt = await command<{status: string; startStep: number; endStep: number; effect: { motions: { targetReached: boolean }[] }}>(
      'robot_move', { worldId, action: { actionId: plan.planId, expectedGeneration, kind: 'trajectory',
        entityId: plan.entityId, jointNames, points: plan.points, plan, tolerance, settleTimeS: 1 } })
  } finally {
    stats = await monitor<{
      worldId: string; generation: number; sceneRevision: number; startStep: number; endStep: number
      samples: number; passed: boolean; targetClearance: { distanceM: number }
      robotContacts: Record<string, { count: number }>
      jointRanges: Record<string, { limits: number[]; maxOverflow: number }>
    }>({ kind: 'monitor-stop' })
  }
  const after = await observe()
  const finalPositions = positions(after)
  const errorsRad = finalPositions.map((q, i) => Math.abs(q - goalPositions[i]!))
  const maxErrorRad = Math.max(...errorsRad)
  assert.equal(receipt.status, 'completed')
  assert.equal(receipt.effect.motions[0]?.targetReached, true)
  assert.equal(stats.worldId, worldId)
  assert.equal(stats.generation, expectedGeneration)
  assert.equal(stats.sceneRevision, world.appliedSceneRevision)
  assert(stats.startStep <= receipt.startStep && receipt.endStep <= stats.endStep)
  assert(receipt.endStep > receipt.startStep && after.stepIndex >= receipt.endStep)
  assert.equal(stats.samples, stats.endStep - stats.startStep + 1)
  assert(stats.passed && stats.targetClearance.distanceM > 0)
  for (const k of ['self', 'target', 'other']) assert.equal(stats.robotContacts[k]?.count, 0)
  for (const name of [...jointNames, ...fingers]) {
    const range = stats.jointRanges[name]!
    assert(range.limits && range.maxOverflow === 0, JSON.stringify({ name, range }))
  }
  assert(maxErrorRad <= tolerance, JSON.stringify(errorsRad))
  return { before, after, directMidpointDistancesM, result, receipt, stats, goalPositions, finalPositions, errorsRad, maxErrorRad, tolerance }
}
