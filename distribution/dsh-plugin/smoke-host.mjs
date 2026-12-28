import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

export const inject = ['sessionController', 'commands', 'scene', 'sim', 'jobs']

export function apply(ctx, config) {
  const receipt = { status: 'FAIL', checks: {} }
  const controller = new AbortController()
  ctx.effect(() => () => controller.abort())
  void run(ctx, config, receipt, controller.signal).catch(error => {
    receipt.error = String(error?.stack ?? error)
  }).finally(() => writeFile(config.receipt, JSON.stringify(receipt, null, 2) + '\n'))
}

async function run(ctx, config, receipt, signal) {
  const { sessionId } = await ctx.sessionController.create({ cwd: config.workspace })
  const resolved = await ctx.sessionController.resolveAgent(sessionId)
  if ('error' in resolved) throw resolved.error
  const { agent } = resolved
  const command = async (name, input) => {
    signal.throwIfAborted()
    const value = await ctx.commands.execute(agent, '/' + name + ' ' + JSON.stringify(input), [], signal)
    if (value?.result.kind !== 'success') throw new Error(name + ' 失败：' + String(value?.result.text))
    return JSON.parse(value.result.text)
  }
  const created = await command('scene_create', { sceneId: 'plugin-acceptance' })
  assert.equal(created.sceneId, 'plugin-acceptance')
  receipt.checks.scene = { sceneId: created.sceneId, revision: created.revision }
  const scene = config.armFixture ? await command('scene_edit', {
    sceneId: created.sceneId,
    expectedRevision: created.revision,
    patch: [{ op: 'add', entity: {
      entityId: 'test-arm',
      name: '验收机械臂',
      transform: { position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] },
      resources: [],
      components: { mujoco: { sourcePath: config.armFixture } },
    }}],
  }) : created
  const world = await command('sim_open', { sceneId: created.sceneId, options: { clock: 'realtime' } })
  assert.equal(world.engineId, 'mujoco')
  assert.equal(world.status, 'ready')
  receipt.checks.world = { engine: world.engineId, version: world.engineVersion, id: world.worldId, generation: world.worldGeneration }
  const first = await command('robot_state', { worldId: world.worldId })
  await delay(350, undefined, { signal })
  const later = await command('robot_state', { worldId: world.worldId })
  assert(later.stepIndex > first.stepIndex)
  receipt.checks.steps = { first: first.stepIndex, last: later.stepIndex, simTime: later.simTime }
  const recording = await command('recording_start', {
    sceneId: created.sceneId, worldId: world.worldId, expectedGeneration: world.worldGeneration, maxDurationS: 5,
  })
  if (config.armFixture) {
    const armPosition = async () => {
      const frame = await command('robot_state', { worldId: world.worldId, entityId: 'test-arm' })
      const joints = frame.entities.find(entity => entity.entityId === 'test-arm')?.joints
      assert(joints?.names.includes('j1'))
      return joints.positions[joints.names.indexOf('j1')]
    }
    const before = await armPosition()
    const motion = await command('joint_move', {
      worldId: world.worldId,
      action: {
        actionId: 'plugin-acceptance-move',
        expectedGeneration: world.worldGeneration,
        kind: 'joint',
        entityId: 'test-arm',
        jointNames: ['j1'],
        positions: [0.3],
        durationS: 0.5,
      },
    })
    assert.equal(motion.status, 'completed')
    const after = await armPosition()
    assert(Math.abs(after - before) > 0.1)
    receipt.checks.robotMotion = { joint: 'j1', before, after, status: motion.status }
    const target = {
      sceneId: created.sceneId, expectedRevision: scene.revision, entityId: 'test-arm',
      worldId: world.worldId, expectedGeneration: world.worldGeneration,
    }
    const loaded = await command('robot_direct', { ...target, action: 'load', profile: { planner: 'local' } })
    assert.equal(loaded.phase, 'loaded')
    const { controlId } = loaded
    const running = await command('robot_direct', { ...target, controlId, action: 'start', focus: '第一关节转到 -12 度' })
    assert.ok(running.jobId)
    let status
    for (let n = 0; n < 150; n++) {
      await delay(100, undefined, { signal })
      status = await command('robot_direct', { ...target, controlId, action: 'status' })
      if (status.phase !== 'running') break
    }
    assert.equal(status.phase, 'completed', JSON.stringify(status))
    const measured = await armPosition()
    assert(Math.abs(measured + Math.PI / 15) < 0.025)
    receipt.checks.direct = { phase: status.phase, measured, step: status.feedback.stepIndex }
    await command('robot_direct', { ...target, controlId, action: 'unload' })
  } else {
    await delay(650, undefined, { signal })
  }
  const stopped = await command('recording_stop', { recordingId: recording.recordingId })
  assert.equal(stopped.status, 'completed')
  assert(stopped.frameCount > 1)
  receipt.checks.recording = { id: stopped.recordingId, frames: stopped.frameCount }
  const close = await command('sim_close', { worldId: world.worldId })
  assert.equal(close.closed, true)
  assert.deepEqual(await command('sim_world_list', {}), [])
  receipt.checks.closed = true
  await command('scene_save', { sceneId: created.sceneId, path: 'plugin-acceptance.json' })
  const reopened = await command('scene_open', { path: 'plugin-acceptance.json', sceneId: 'plugin-acceptance-reopened' })
  assert.equal(reopened.sceneId, 'plugin-acceptance-reopened')
  assert.deepEqual(reopened.entities.map(entity => entity.entityId), scene.entities.map(entity => entity.entityId))
  receipt.checks.reopened = reopened.sceneId
  receipt.status = 'PASS'
}
