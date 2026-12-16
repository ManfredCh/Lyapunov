import assert from 'node:assert/strict'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const inject = ['sessionController', 'commands', 'scene', 'sim', 'jobs', 'tools', 'sessionProjections']

export function apply(ctx, config) {
  const receipt = { status: 'FAIL', checks: {} }
  const controller = new AbortController()
  ctx.effect(() => () => controller.abort())
  void run(ctx, config, receipt, controller.signal).catch(error => {
    receipt.error = String(error?.stack ?? error)
  }).finally(() => writeFile(config.receipt, JSON.stringify(receipt, null, 2) + '\n'))
}

async function run(ctx, config, receipt, signal) {
  const createAgent = async () => {
    const { sessionId } = await ctx.sessionController.create({ cwd: config.workspace })
    const result = await ctx.sessionController.resolveAgent(sessionId)
    if ('error' in result) throw result.error
    return result.agent
  }
  const coordinator = await createAgent()
  const worker = await createAgent()
  const verifier = await createAgent()
  const invoke = async (agent, name, input) => {
    signal.throwIfAborted()
    const result = await ctx.commands.execute(agent, '/' + name + ' ' + JSON.stringify(input), [], signal)
    if (result?.result.kind !== 'success') throw Error(name + ' · ' + String(result?.result.text))
    return JSON.parse(result.result.text)
  }
  const campaignId = 'migration-acceptance'
  const sceneId = 'graph-arm'
  const taskId = 'dev-arm'
  const goal = { kind: 'joint-in-range', entityId: 'arm', jointName: 'j1', min: 0.23, max: 0.37 }
  const { campaign } = await invoke(coordinator, 'campaign_init', {
    campaignId,
    tasks: [{ taskId, sceneId, partition: 'dev', goal }, { taskId: 'heldout-arm', sceneId: 'heldout-arm', partition: 'heldout', goal }],
    budget: { maxToolCalls: 100, maxSimSteps: 30000, maxWallSeconds: 300 },
  })
  assert.equal(campaign.campaignId, campaignId)
  await assert.rejects(invoke(worker, 'campaign_transition', {
    campaignId, taskId: 'heldout-arm', to: 'heldout-eval', role: 'worker',
  }), /CAMPAIGN_PARTITION_VIOLATION/)
  const workerRun = await invoke(worker, 'campaign_transition', { campaignId, taskId, to: 'exploring', role: 'worker' })
  await invoke(worker, 'campaign_transition', { campaignId, taskId, to: 'debugging', role: 'worker' })
  const executePhysical = async (agent, name) => {
    await invoke(agent, 'scene_create', { sceneId })
    await invoke(agent, 'scene_import', {
      path: 'arm.xml', category: 'robot', sceneId, entityId: 'arm', resourceId: name + '-arm', alignBottomToSurface: false, physicalize: false,
    })
    const world = await invoke(agent, 'sim_open', { sceneId, options: { clock: 'realtime' } })
    const input = { worldId: world.worldId, expectedGeneration: world.worldGeneration, predicates: goal, checkSpec: false }
    assert.equal((await invoke(agent, 'sim_task_check', input)).taskAchieved, false)
    const action = await invoke(agent, 'joint_move', { worldId: world.worldId, action: {
      actionId: name + '-move', kind: 'joint', expectedGeneration: world.worldGeneration, entityId: 'arm',
      jointNames: ['j1'], positions: [0.30], durationS: 0.5,
    } })
    assert.equal(action.status, 'completed')
    const verdict = await invoke(agent, 'sim_task_check', input)
    assert.equal(verdict.taskAchieved, true)
    assert.equal(verdict.worldId, world.worldId)
    await invoke(agent, 'sim_close', { worldId: world.worldId })
    return { worldId: world.worldId, step: verdict.stepIndex, generation: world.worldGeneration }
  }
  receipt.checks.workerPhysics = await executePhysical(worker, 'worker')
  const recorded = await invoke(worker, 'campaign_record_run', { campaignId, taskId, role: 'worker', summary: { outcome: 'success' } })
  assert.equal(recorded.runId, workerRun.runId)
  const artifact = join(config.workspace, '.lyapunov', 'campaigns', campaignId, 'runs', workerRun.runId, 'calls.jsonl')
  const rows = (await readFile(artifact, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert(rows.some(row => row.tool === 'sim_task_check'))
  receipt.checks.workerArtifact = { calls: rows.length, runId: workerRun.runId }
  const skillId = 'plugin-joint-range'
  const packId = 'low_cost_robot_arm'
  await invoke(worker, 'skill_propose', { packId, proposal: {
    packId, skillId, failureSignature: { reasonCodes: ['JOINT_OUT_OF_RANGE'], description: '转轴尚未进入目标区间' },
    applicableWhen: { robotKinds: ['arm'], taskShape: 'joint-motion', description: '位置受控的机械臂关节' },
    fixStrategy: '先以受控位置运动进入目标区间，再用实测谓词核对',
    program: [{ tool: 'joint_move', input: { positions: [0.30] } }],
    devEvidence: { runIds: [workerRun.runId], checkedAt: new Date().toISOString() },
  } })
  await assert.rejects(invoke(coordinator, 'skill_promote', { skillId, packId }), /SKILL_NOT_VERIFIED/)
  const verifierRun = await invoke(verifier, 'campaign_transition', { campaignId, taskId, to: 'verifying', role: 'verifier' })
  receipt.checks.verifierPhysics = await executePhysical(verifier, 'verifier')
  assert.notEqual(receipt.checks.verifierPhysics.worldId, receipt.checks.workerPhysics.worldId)
  assert.notEqual(verifierRun.runId, workerRun.runId)
  await invoke(verifier, 'campaign_record_run', { campaignId, taskId, role: 'verifier', summary: { outcome: 'success' } })
  await invoke(verifier, 'skill_verify_record', { skillId, packId, verifierRunId: verifierRun.runId, reproducedTaskIds: [taskId], attempts: 1, passed: true })
  const promotion = await invoke(coordinator, 'skill_promote', { skillId, packId })
  assert(promotion.promotion)
  const library = await invoke(coordinator, 'pack_skill_list', { packId })
  assert(JSON.stringify(library).includes(skillId))
  receipt.checks.skill = { skillId, verifierRunId: verifierRun.runId, rejectedBeforeVerification: true }
  const commands = ctx.commands.list(coordinator).map(row => row.name)
  for (const name of ['asset_prepare_usd', 'nurec_evaluate', 'lab_mimic_run', 'simfoundry_match_poses']) assert(commands.includes(name), name)
  receipt.checks.desktopWorkflowEntries = ['asset_prepare_usd', 'nurec_evaluate', 'lab_mimic_run', 'simfoundry_match_poses']
  if (config.testOfflineUsd) {
    const job = await invoke(coordinator, 'asset_prepare_usd', {
      sourcePath: 'workflow-fixture.glb', upAxis: 'y', scale: 1, massKg: 1, collision: 'convexHull',
    })
    const settled = await ctx.jobs.wait(job.jobId, 30000, coordinator.id, signal)
    assert.equal(settled.status, 'completed', JSON.stringify(settled))
    const files = await readdir(job.outputDir, { recursive: true })
    const nativeUsd = files.find(name => /\.usd[ac]?$/.test(name) && !name.startsWith('materials/'))
    assert(nativeUsd, 'USD 作业未落盘 USD')
    const registered = await invoke(coordinator, 'scene_import', {
      path: join(job.outputDir, nativeUsd), category: 'object', resourceId: 'prepared-usd', physicalize: false,
    })
    const verified = await invoke(coordinator, 'asset_verify', { resourceId: 'prepared-usd' })
    assert.equal(verified.valid, true)
    receipt.checks.offlineUsd = { jobId: job.jobId, path: nativeUsd, files: files.length, verified: verified.valid, registered: Boolean(registered) }
  }
  if (config.testCrowd) {
    const catalog = await invoke(coordinator, 'human_catalog', {})
    assert.equal(catalog.avatars.length, 12)
    const humanScene = await invoke(coordinator, 'scene_create', { sceneId: 'crowd-acceptance' })
    const spawned = await invoke(coordinator, 'human_catalog_spawn', {
      sceneId: humanScene.sceneId, expectedRevision: humanScene.revision, count: 1, seed: 11,
      avatarIds: [catalog.avatars[0].avatarId], region: { min: [-5, -2, 0], max: [5, 2, 0] },
    })
    assert.equal(spawned.entityIds.length, 1, JSON.stringify(spawned))
    const world = await invoke(coordinator, 'sim_open', { sceneId: humanScene.sceneId, options: { clock: 'realtime' } })
    const readPosition = async () => {
      const value = await invoke(coordinator, 'robot_state', { worldId: world.worldId, entityId: spawned.entityIds[0] })
      return value.entities.find(entity => entity.entityId === spawned.entityIds[0])?.transform.position
    }
    const before = await readPosition()
    const action = await invoke(coordinator, 'crowd_start', {
      sceneId: humanScene.sceneId, worldId: world.worldId, expectedGeneration: world.worldGeneration,
      entityIds: spawned.entityIds, durationS: 0.8, actionId: 'plugin-human-walk',
    })
    const after = await readPosition()
    assert(before && after && Math.hypot(after[0] - before[0], after[1] - before[1]) > 0.03)
    await invoke(coordinator, 'sim_close', { worldId: world.worldId })
    receipt.checks.crowd = { availableAvatars: catalog.avatars.length, avatar: catalog.avatars[0].avatarId, before, after, actionStatus: action.status }
  }
  receipt.status = 'PASS'
}
