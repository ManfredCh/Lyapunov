/** Node 24: node --experimental-transform-types script/verify-windows-mujoco.ts
 * 追加 --trajectory 可复跑 OMPL 绕障，需要 SDK Python 安装 OMPL。
 * 复用 DSH 原生工具管线、会话策略和 ACL runner，不启动 Electron 或语言模型。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import Commands from '@deepseek-ai/dsh-commands'
import Jobs from '@deepseek-ai/dsh-jobs-local'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import LocalSandbox from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { SessionId } from '@deepseek-ai/dsh-session'
import { executeToolCall } from '../packages/lyapunov-contracts/src/tool-input.ts'
import { identityTransform, type Frame, type SceneSnapshot, type WorldHandle } from '../packages/lyapunov-contracts/src/types.ts'
import { resolveSdkPython } from '../packages/lyapunov-product-bundle/src/sdk-python.mjs'
import * as ompl from '../packages/motion-ompl/src/plugin.ts'
import * as robot from '../packages/robot-tools/src/plugin.ts'
import * as scene from '../packages/scene-kit/src/plugin.ts'
import type { RobotDescription } from '../packages/sim-contract/src/index.ts'
import * as mujoco from '../packages/sim-mujoco/src/plugin.ts'

assert.equal(process.platform, 'win32', '需要原生 Windows')
const root = resolve(import.meta.dirname, '..')
const model = join(root, 'materials/robots/franka_panda/franka_emika_panda/panda.xml')
const sdk = resolveSdkPython(root, 'mujoco')
const withTrajectory = process.argv.includes('--trajectory')
const ctx = new Context()
const workspace = await mkdtemp(join(tmpdir(), 'lyapunov-franka-'))
try {
  await ctx.plugin(Timer)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Commands)
  await ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: workspace })
  await ctx.plugin(LocalSandbox, {})
  if (withTrajectory) {
    await ctx.plugin(Jobs)
    await ctx.plugin(Subprocess)
    await ctx.plugin(ompl, { python: sdk.python })
  }
  await ctx.plugin(scene, { dataRoot: join(workspace, 'data'), productRoot: root })
  await ctx.plugin(mujoco, { pythonPath: sdk.python })
  await ctx.plugin(robot)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(SessionId('windows-franka'), {}, { cwd: workspace })
  const policy = ctx.sandboxPolicy.resolve({ session: agent.session })
  assert.equal(policy.mode, 'workspace-write')
  assert.equal(policy.workspaceRoot, workspace)
  let sequence = 0
  async function tool<T>(name: string, input?: unknown): Promise<T> {
    const result = await executeToolCall(ctx, {
      name, arguments: name === 'motion_path' ? { request_json: JSON.stringify(input) } : input === undefined ? {} : { input }, agent,
      callId: ToolCallId(`windows-${++sequence}`), signal: AbortSignal.timeout(90_000),
    })
    if (result.isError) throw Error(`${name}: ${result.error.message}`)
    return result.value as T
  }
  const { sceneId } = await tool<SceneSnapshot>('scene_create', { sceneId: 'franka-drop' })
  const imported = await tool<{ snapshot: SceneSnapshot }>('scene_import', {
    sceneId, category: 'robot', entityId: 'panda', path: model, transform: identityTransform(),
  })
  const half = 0.025
  const { revision } = await tool<SceneSnapshot>('scene_edit', {
    sceneId, expectedRevision: imported.snapshot.revision, patch: [{ op: 'add', entity: {
      entityId: 'cube', name: '5 cm 方块', resources: [],
      transform: { ...identityTransform(), position: [0.55, 0.4, 0.5] },
      components: { collision: { shape: 'box', halfExtents: [half, half, half] }, rigidBody: { type: 'dynamic', massKg: 0.05 } },
    } }],
  })
  const world = await tool<WorldHandle>('sim_open', { sceneId, options: { startPaused: true, timestepS: 0.002 } })
  const { worldId, worldGeneration: expectedGeneration } = world
  let measurements
  try {
    assert.equal(world.engineId, 'mujoco')
    assert.equal(world.appliedSceneRevision, revision)
    const backend = await ctx.sandbox.describe()
    assert.equal(backend?.runner, 'windows-acl')
    const worker = JSON.parse(await readFile(join(workspace, '.lyapunov', 'sessions', agent.id, 'sim', 'worker.json'), 'utf8'))
    assert.equal(worker.LYAPUNOV_SIM_SANDBOX_MODE, policy.mode)
    assert.equal(worker.LYAPUNOV_SIM_SESSION, agent.id)
    const arm = await tool<RobotDescription>('robot_describe', { worldId, entityId: 'panda' })
    assert.equal(arm.expectedGeneration, expectedGeneration)
    assert.equal(arm.controlledJointNames.length, 7)
    assert.equal(arm.joints.length, 9)
    const observe = async () => {
      const frame = await tool<Frame>('robot_state', { worldId, contacts: true })
      assert.equal(frame.worldId, worldId)
      assert.equal(frame.generation, expectedGeneration)
      assert.equal(frame.sceneRevision, revision)
      assert.equal(frame.executionMode, 'physical-contact')
      const cube = frame.entities.find(e => e.entityId === 'cube')
      const joints = frame.entities.find(e => e.entityId === 'panda')?.joints
      assert(cube && joints && joints.positions.length === arm.joints.length && joints.positions.every(Number.isFinite))
      const velocity = cube.sensors?.bodyLinearVelocityMps
      assert(Array.isArray(velocity) && velocity.length === 3 && velocity.every(Number.isFinite))
      const contacts = frame.contacts?.filter(({ geom1, geom2 }) =>
        (geom1.startsWith('cube/') && world.groundGeomNames?.includes(geom2)) ||
        (geom2.startsWith('cube/') && world.groundGeomNames?.includes(geom1)))
      return { stepIndex: frame.stepIndex, simTime: frame.simTime, zM: cube.transform.position[2],
        speedMps: Math.hypot(...velocity), contacts, joints }
    }
    const before = await observe()
    assert.equal(before.stepIndex, 0)
    assert.equal(before.zM, 0.5)
    await tool('sim_set_paused', { worldId, expectedGeneration, paused: false })
    const samples = []
    for (const target of [1, 1.25]) {
      const deadline = Date.now() + 15_000
      let sample
      do {
        assert(Date.now() < deadline, '仿真时钟未到达取样时间')
        await delay(50)
        sample = await observe()
      } while (sample.simTime < target || sample.stepIndex <= (samples.at(-1)?.stepIndex ?? 0))
      assert(Math.abs(sample.zM - half) < 0.001 && sample.speedMps < 0.001 && sample.contacts?.length,
        `方块未在地面落稳：${JSON.stringify(sample)}`)
      samples.push(sample)
    }
    measurements = { sdk, backend, worker, world, arm, before, samples }
  } finally {
    await tool('sim_close', { worldId })
  }
  let trajectory
  if (withTrajectory) {
    const { verifyWindowsTrajectory } = await import('./verify-windows-trajectory.ts')
    const obstacle = await tool<SceneSnapshot>('scene_create', { sceneId: 'franka-obstacle' })
    const robot = await tool<{ snapshot: SceneSnapshot }>('scene_import', {
      sceneId: obstacle.sceneId, category: 'robot', entityId: 'panda', path: model, transform: identityTransform(),
      components: { controller: { gripper: {
        jointNames: ['finger_joint1', 'finger_joint2'], actuator: 'actuator8', maxWidthM: .08, controlRange: [0, 255],
      } } },
    })
    await tool('scene_edit', {
      sceneId: obstacle.sceneId, expectedRevision: robot.snapshot.revision, patch: [{ op: 'add', entity: {
        entityId: 'block', name: '固定障碍', resources: [],
        transform: { ...identityTransform(), position: [.5545 * Math.cos(.65), .5545 * Math.sin(.65), .593] },
        components: { collision: { shape: 'box', halfExtents: [half, half, half] }, rigidBody: { type: 'static' } },
      } }],
    })
    const live = await tool<WorldHandle>('sim_open', { sceneId: obstacle.sceneId, options: { startPaused: false, timestepS: .002 } })
    try {
      await tool('robot_gripper', { worldId: live.worldId, action: {
        actionId: 'prepare-gripper', expectedGeneration: live.worldGeneration, kind: 'gripper',
        entityId: 'panda', widthM: .06, durationS: .5, settleTimeS: 1,
      } })
      trajectory = await verifyWindowsTrajectory(tool, live, sdk.python, workspace)
    } finally {
      await tool('sim_close', { worldId: live.worldId })
    }
  }
  const worldsAfterClose = await tool('sim_world_list')
  assert.deepEqual(worldsAfterClose, [])
  console.log(JSON.stringify({ ...measurements, trajectory, worldsAfterClose }, null, 2))
} finally {
  try { await ctx.fiber.dispose() } finally { await rm(workspace, { recursive: true, force: true }) }
}
