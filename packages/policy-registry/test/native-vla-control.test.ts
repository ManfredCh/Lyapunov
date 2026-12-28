/** 固定本地 SmolVLA 与真实 LIBERO 的集成检查。不开网络，短动作窗口不作任务成功判据。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, symlink, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import Commands from '@deepseek-ai/dsh-commands'
import Jobs from '@deepseek-ai/dsh-jobs-local'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { executeToolCall } from '../../lyapunov-contracts/src/tool-input.ts'
import { BenchmarkAdapter } from '../../benchmark-libero/src/operations.ts'
import * as workflows from '../../robot-workflows/src/plugin.ts'
import * as policy from '../src/plugin.ts'

const {
  LYAPUNOV_TEST_VLA_FOLDER: folder,
  LYAPUNOV_TEST_LIBERO_ROOT: libero,
  LYAPUNOV_TEST_VLA_PYTHON: python,
  LYAPUNOV_HF_HOME: hf,
} = process.env
test(
  'SmolVLA 目录 → 双相机与本体匹配 → S2 / S0 → 官方动作与读回',
  {
    timeout: 240000,
    skip: folder && libero && python && hf ? false : '需本机固定权重、处理器、LeRobot 与 LIBERO',
  },
  async () => {
    assert.equal(process.env.HF_ENDPOINT, 'https://hf-mirror.com')
    assert.equal(process.env.HF_HUB_OFFLINE, '1')
    const output = process.env.LYAPUNOV_TEST_VLA_OUTPUT
    if (output) await mkdir(output, { recursive: true })
    const root = await mkdtemp(join(output ?? tmpdir(), 'vla-control-'))
    const ctx = new Context()
    const isolatedRoot = join(root, 'bench')
    const sim = new BenchmarkAdapter({
      isolatedRoot,
      pythonPath: resolve(libero!, 'libero-env/bin/python'),
      sessionId: 'vla-control',
    })
    try {
      await mkdir(isolatedRoot)
      await symlink(resolve(libero!, 'libero-source'), join(isolatedRoot, 'libero-source'), 'dir')
      await ctx.plugin(Timer)
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(Commands)
      await ctx.plugin(Jobs)
      await ctx.plugin(ToolJobs)
      const harness = await mountAgentLoopTestHarness(ctx),
        agent = await harness.create(SessionId('vla-control'), {}, { cwd: root })
      const getWorld = (id: unknown) => {
        assert.equal(id, agent.id)
        return sim
      }
      ctx.reflect.provide('sim', { forSession: getWorld } as never)
      ctx.reflect.provide('scene', {
        forSession: (id: unknown) => ({ inspect: async () => getWorld(id).scene('vla') }),
      } as never)
      await ctx.plugin(policy, { guest: true, dataDirectory: root, pythonPath: python })
      await ctx.plugin(workflows)
      let seq = 0
      const call = async (name: string, input: Record<string, unknown>) => {
        const response = await executeToolCall(ctx, {
          name,
          arguments: { input },
          callId: ToolCallId('vla-' + ++seq),
          signal: AbortSignal.timeout(120000),
          agent,
        })
        assert.equal(response.isError, false, JSON.stringify(response).slice(0, 500))
        return response.value as Record<string, any>
      }
      const registered = await call('policy_load_local', { kind: 'vla', directoryPath: folder })
      assert.equal(registered.status, 'LOCAL_VLA_REGISTERED', JSON.stringify(registered))
      assert.deepEqual(registered.localEntry.kinds, ['vla'])
      const identity = registered.identity
      const prepared = await call('policy_prepare', { kind: 'vla', ...identity })
      assert.equal(prepared.status, 'PREPARED', JSON.stringify(prepared).slice(0, 600))
      await sim.load({
        suite: 'libero_goal',
        taskId: 'turn_on_the_stove',
        seed: 0,
        initialStateRef: '0',
        worldId: 'vla',
      })
      const world = (await sim.listWorlds())[0]!
      assert.ok(world)
      const target = {
        worldId: world.worldId,
        sceneId: world.sceneId,
        entityId: 'official-robot',
        expectedGeneration: world.worldGeneration,
        expectedRevision: world.appliedSceneRevision,
      }
      const match = await call('policy_match', { ...target, ...identity })
      assert.equal(match.status, 'MATCHED')
      assert.equal(match.vlaAdapter.actionDim, 7)
      const loaded = await call('robot_direct', {
        ...target,
        action: 'load',
        profile: { planner: 'local', vla: identity, program: 'vla(0.15)\nwait(0.1)' },
      })
      assert.equal(loaded.phase, 'loaded')
      const start = await call('robot_direct', {
        ...target,
        action: 'start',
        controlId: loaded.controlId,
        focus: '运行程序',
      })
      assert.ok(start.jobId)
      await ctx.jobs.wait(start.jobId, 115000, agent.id)
      const done = await call('robot_direct', { ...target, action: 'status' })
      assert.equal(done.phase, 'completed', JSON.stringify(done).slice(-800))
      const receipt = JSON.parse(await readFile(join(root, 'policy-runs', done.lastPolicyRun, 'result.json'), 'utf8'))
      assert.equal(receipt.status, 'COMPLETED')
      assert.equal(receipt.controls, 3)
      assert.equal(receipt.inferences, 1)
      assert.equal(done.feedback.stepIndex, loaded.feedback.stepIndex + receipt.controls)
      console.log(
        'DIRECT_VLA',
        JSON.stringify({
          run: done.lastPolicyRun,
          root,
          step: done.feedback.stepIndex,
          actionDim: match.vlaAdapter.actionDim,
          controls: receipt.controls,
          inferences: receipt.inferences,
          taskAchieved: receipt.taskAchieved,
        }),
      )
    } finally {
      await ctx.fiber.dispose()
      await sim.dispose()
      if (!output) await rm(root, { recursive: true, force: true })
    }
  },
)
