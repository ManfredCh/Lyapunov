/** 每张画布独立创建世界。只采信 MuJoCo 逐周期回读，不用指令积分替代位移。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import AttachmentLocal from '@deepseek-ai/dsh-attachment-local'
import Commands from '@deepseek-ai/dsh-commands'
import Jobs from '@deepseek-ai/dsh-jobs-local'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Frame } from '../../lyapunov-contracts/src/types.ts'
import { SceneOperations } from '../../scene-kit/src/operations.ts'
import { MuJoCoProvider } from '../../sim-mujoco/src/provider.ts'
import { prepareDefaultRobotPolicies } from '../src/default-robot-policies.ts'
import * as policy from '../src/plugin.ts'
import * as workflows from '../../robot-workflows/src/plugin.ts'
import { compileCanvas } from '../../robot-workflows/src/canvas-compiler.ts'
import { G1_TEMPLATES, g1Canvas } from '../../robot-workflows/src/g1-templates.ts'
import type { CanvasCommand } from '../../robot-workflows/src/control-canvas.ts'

const env = process.env
const product = resolve(env.LYAPUNOV_POLICY_TEST_PRODUCT_ROOT || resolve(import.meta.dirname, '../../..'))
const policyPython = env.LYAPUNOV_POLICY_TEST_PYTHON || join(product, '.runtime/policy-python/bin/python')
const simPython = env.LYAPUNOV_MUJOCO_PYTHON || join(product, '.runtime/sim-python/bin/python')
const workerPath = join(product, 'packages/sim-mujoco/python/worker.py')
const missing = [join(product, 'packs/default-policy-supply.json'), policyPython, simPython, workerPath].filter(p => !existsSync(p))
const entityId = 'unitree_g1'
const wrap = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle))
const save = (path: string, value: unknown) => writeFile(path, JSON.stringify(value, null, 2) + '\n')

function sample(frame: Frame) {
  const root = frame.entities.find(e => e.entityId === entityId)?.transform
  assert.ok(root)
  const { position: xyz, quaternion: xyzw } = root
  assert.ok([...xyz, ...xyzw, frame.simTime].every(Number.isFinite))
  assert.ok(Math.abs(Math.hypot(...xyzw) - 1) < 1e-4)
  const [x, y, z, w] = xyzw
  const yaw = Math.atan2(2 * (w*z + x*y), 1 - 2 * (y*y + z*z))
  const tilt = Math.acos(Math.max(-1, Math.min(1, 1 - 2 * (x*x + y*y))))
  return { time: frame.simTime, step: frame.stepIndex, xyz, xyzw, yaw, tilt }
}

function assess(id: string, initial: Frame, frames: Frame[], commands: CanvasCommand[]) {
  const start = sample(initial)
  const points = [start, ...frames.map(sample)].map(p => ({
    ...p, t: p.time - start.time, x: p.xyz[0] - start.xyz[0], y: p.xyz[1] - start.xyz[1],
    z: p.xyz[2], yawDelta: wrap(p.yaw - start.yaw),
  }))
  const end = points.at(-1)!
  const minHeightM = Math.min(...points.map(p => p.z))
  const peakTiltRad = Math.max(...points.map(p => p.tilt))
  const maxDriftM = Math.max(...points.map(p => Math.hypot(p.x, p.y)))
  const tail = points.filter(p => p.t >= end.t - 0.4 - 1e-6)
  const tailDriftM = Math.max(...tail.map(p => Math.hypot(p.x - end.x, p.y - end.y)))
  const tailYawRad = Math.max(...tail.map(p => Math.abs(wrap(p.yaw - end.yaw))))
  const at = (seconds: number) => points.find(p => Math.abs(p.t - seconds) < 1e-6)
  let elapsed = 0
  const segments = commands.map(command => {
    const from = at(elapsed)
    elapsed += command.seconds
    const to = at(elapsed)
    if (!from || !to) return { command, from, to, valid: false }
    const dx = to.x - from.x, dy = to.y - from.y, dyaw = wrap(to.yaw - from.yaw)
    const valid = (!command.vx || dx * Math.sign(command.vx) >= 0.05)
      && (!command.vy || dy * Math.sign(command.vy) >= 0.05)
      && (!command.yaw || dyaw * Math.sign(command.yaw) >= 0.12)
    return { command, from, to, dx, dy, dyaw, valid }
  })
  // 本用例的验收阈值，位置单位米，角度单位弧度。回正须缩小与初始侧向位置的距离。
  const checks = {
    continuous: points.every((p, i) => Math.abs(p.t - i * 0.02) < 1e-6) && Math.abs(end.t - elapsed) < 1e-6,
    upright: minHeightM >= 0.62 && peakTiltRad <= 0.45,
    settled: tailDriftM <= 0.06 && tailYawRad <= 0.1,
    direction: segments.every(s => s.valid),
    task: id === 'g1-stand' ? maxDriftM <= 0.1 && Math.abs(end.yawDelta) <= 0.15
      : id === 'g1-forward' ? end.x >= 0.12 && Math.abs(end.y) < end.x
      : id === 'g1-turn' ? end.yawDelta >= 0.15 && maxDriftM <= 0.18
      : id === 'g1-shuttle' ? Math.max(...points.map(p => p.x)) - end.x >= 0.05
      : id === 'g1-sidestep' && Math.max(...points.map(p => p.y)) - Math.abs(end.y) >= 0.05,
  }
  return { start, end, minHeightM, peakTiltRad, maxDriftM, tailDriftM, tailYawRad, segments, checks }
}

function compile(id: string) {
  const canvas = g1Canvas(id, entityId)
  const preset = env.LYAPUNOV_G1_PRESET || 'feedback'
  const s2 = canvas.nodes.find(n => n.kind === 's2')!
  const focus = s2.config.focus
  if (preset === 'custom') {
    s2.config = { source: 'custom', focus, settings: JSON.stringify({ speedScale: 0.9, maxSpeed: 0.45, maxYaw: 0.5, headingGain: 0.25 }) }
  } else if (preset !== 'feedback') {
    assert.ok(['miniskydive', 'openskydive'].includes(preset), '未知 S2 预设')
    s2.config = { source: 'github', preset, focus }
  }
  if (env.LYAPUNOV_G1_WAM === '1') {
    canvas.nodes.push({ id: 'wam', kind: 'wam', x: 0, y: 72, label: 'WAM', config: { source: 'builtin', preset: 'kinematic' } })
    canvas.edges.push({ id: 'wam-s2', from: 'wam', to: s2.id })
  }
  const build = compileCanvas(canvas)
  assert.deepEqual(build.issues, [])
  assert.equal(build.lanes.length, 1)
  const lane = build.lanes[0]!
  assert.equal(lane.policy?.config.source, 'bound')
  assert.equal(lane.robot.config.entityId, entityId)
  assert.ok(lane.s2?.config.focus)
  return { canvas, lane }
}

const title = 'G1 画布经原直控命令连续执行并核验逐帧姿态和方向'
if (missing.length) test.skip(title + '，缺少真实策略供给或解释器 ' + missing.join(', '), () => {})
else test(title, { timeout: 600_000 }, async () => {
  const ids = env.LYAPUNOV_G1_CASES?.split(',').map(s => s.trim()) ?? G1_TEMPLATES.map(t => t.id)
  const cases = [...new Set(ids)].map(id => ({ id, ...compile(id) }))
  const root = await realpath(await mkdtemp(join(tmpdir(), 'g1-canvas-')))
  const data = join(root, 'data'), runs = join(data, 'policy-runs')
  const output = resolve(env.LYAPUNOV_G1_OUTPUT || join(root, 'output'))
  const ctx = new Context(), sim = new MuJoCoProvider({ pythonPath: simPython, workerPath })
  const scene = new SceneOperations(join(root, 'scene'), { productRoot: product })
  try {
    await mkdir(runs, { recursive: true })
    await mkdir(output, { recursive: true })
    const defaults = await prepareDefaultRobotPolicies(product, data, { pythonPath: policyPython })
    const row = defaults.find(r => r.packId === entityId)
    assert.ok(row?.status === 'PREPARED' && row.prepared, row?.detail || 'G1 供给未就绪')
    await ctx.plugin(Timer)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Commands)
    await ctx.plugin(Jobs)
    await ctx.plugin(ToolJobs)
    await ctx.plugin(AttachmentLocal, { dshHome: join(root, 'dsh') })
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create(SessionId('g1-canvas-cpu'), {}, { cwd: root })
    const owned = (id: unknown, value: unknown) => { assert.equal(String(id), String(agent.id)); return value }
    ctx.reflect.provide('sim', { forSession: (id: unknown) => owned(id, sim) } as never)
    ctx.reflect.provide('scene', { forSession: (id: unknown) => owned(id, scene) } as never)
    await ctx.plugin(policy, { guest: true, dataDirectory: data, pythonPath: policyPython })
    await ctx.plugin(workflows)
    const summary = []
    let reference: ReturnType<typeof sample> | undefined
    for (const { id, canvas, lane } of cases) {
      const dir = join(output, id)
      await mkdir(dir, { recursive: true })
      const prior = new Set(await readdir(runs))
      try {
        const sceneId = 'canvas-' + id
        const base = await scene.create({ sceneId, template: 'physics-workspace' })
        const snapshot = await scene.scene.commit({ sceneId, expectedRevision: base.revision, patch: [{ op: 'add', entity: {
          entityId, name: entityId, resources: [], components: row.prepared.components,
          transform: { position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] },
        } }] })
        const world = await sim.open(snapshot, row.prepared.worldOptions)
        try {
          const target = { sceneId, entityId, worldId: world.worldId, expectedGeneration: world.worldGeneration, expectedRevision: snapshot.revision }
          const direct = async (input: Record<string, unknown>) => {
            const response = await ctx.commands.execute(agent, '/robot_direct ' + JSON.stringify({ ...target, ...input }), [], AbortSignal.timeout(30_000))
            if (response?.result.kind !== 'success') throw Error(String(response?.result.text))
            return JSON.parse(response.result.text ?? '{}')
          }
          const profile = { planner: 'local', program: lane.program, supervisor: lane.s2!.config, wam: lane.wam?.config,
            policy: { provider: row.provider, modelId: row.modelId, revision: row.revision } }
          await save(join(dir, 'input.json'), { target, canvas, profile })
          const before = await sim.observe(world.worldId, { entityIds: [entityId] })
          reference ??= sample(before)
          assert.deepEqual(sample(before), reference)
          const loaded = await direct({ action: 'load', profile })
          assert.equal(loaded.phase, 'loaded')
          const started = await direct({ action: 'start', controlId: loaded.controlId, focus: '运行程序' })
          assert.ok(started.jobId)
          await ctx.jobs.wait(started.jobId, 90_000, agent.id)
          const state = await direct({ action: 'status' })
          await save(join(dir, 'state.json'), state)
          const added = (await readdir(runs)).filter(name => !prior.has(name))
          assert.deepEqual(added, [state.lastPolicyRun], '每张画布应只启动一次策略运行')
          const run = join(runs, added[0]!)
          const result = JSON.parse(await readFile(join(run, 'result.json'), 'utf8'))
          assert.equal(result.worldId, world.worldId)
          assert.deepEqual(sample(result.initialState), reference)
          const rows = (await readFile(join(run, 'trace.jsonl'), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
          const frames = rows.map(r => r.frame as Frame)
          const commands = lane.s0.flatMap(n => n.config.commands!)
          const metrics = assess(id, result.initialState, frames, commands)
          const expected = commands.flatMap((c, i) => Array(Math.round(c.seconds * 50)).fill(i))
          const traceValid = rows.every((r, i) => r.cycle === i && r.segment === expected[i]
            && r.frame.worldId === world.worldId && r.frame.generation === world.worldGeneration
            && r.inferenceFrame?.stepIndex === (i ? frames[i - 1]!.stepIndex : before.stepIndex)
            && Boolean(r.prediction) === Boolean(lane.wam))
          const execution = traceValid && state.phase === 'completed' && result.status === 'COMPLETED' && result.device === 'cpu'
            && result.controls === frames.length && result.inferences === frames.length && result.stop?.stopped === true
          const passed = execution && Object.values(metrics.checks).every(Boolean)
          const report = { id, passed, execution, traceValid, runId: result.runId, controls: result.controls, ...metrics }
          summary.push(report)
          await save(join(dir, 'metrics.json'), report)
          console.log('G1_CANVAS', id, passed, JSON.stringify({ checks: metrics.checks, end: metrics.end }))
        } finally { await sim.close(world.worldId) }
      } catch (error) {
        summary.push({ id, passed: false, error: String(error) })
        console.error('G1_CANVAS', id, String(error))
      } finally {
        if (env.LYAPUNOV_G1_OUTPUT) {
          for (const name of await readdir(runs)) {
            if (!prior.has(name)) await cp(join(runs, name), join(dir, name), { recursive: true })
          }
        }
        await save(join(output, 'summary.json'), summary)
      }
    }
    assert.deepEqual(summary.filter(r => !r.passed).map(r => r.id), [])
  } finally {
    await sim.dispose()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
