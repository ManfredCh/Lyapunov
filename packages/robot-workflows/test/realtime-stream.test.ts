/**
 * Offline unit & Cordis composition tests for Skydive-style full-duplex real-time robot streaming.
 * Covers C² bounded-jerk OTG, mid-flight redirect latency & continuity, full-duplex chunk push,
 * zero-oracle visual servoing, empty-grasp recovery, session/generation isolation, and clean disposal.
 */
import { expect, test } from 'bun:test'
import { Context } from '@deepseek-ai/cordis'
import Commands from '@deepseek-ai/dsh-commands'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Frame, WorldHandle, ActionReceipt } from '../../lyapunov-contracts/src/types.ts'
import type { RobotDescription, SimAction, SimService, SimWorlds } from '../../sim-contract/src/index.ts'
import {
  applyVisualServoDelta,
  RealtimeStreamRegistry,
  stepBoundedJerkOtg,
  type OtgAxisState,
} from '../src/realtime-stream.ts'
import { applyRealtimeStream } from '../src/realtime-stream-plugin.ts'

function createMockSim(options: {
  worldId?: string
  generation?: number
  robotId?: string
  clock?: 'realtime' | 'manual'
  initialJoints?: number[]
  gripperWidthM?: number
  stepDelayMs?: number
} = {}) {
  const worldId = options.worldId ?? 'w-stream'
  let generation = options.generation ?? 1
  const robotId = options.robotId ?? 'arm-1'
  const clock = options.clock ?? 'realtime'
  const positions = [...(options.initialJoints ?? [0, 0])]
  let gripperPos = options.gripperWidthM ?? 0.04
  let stepIndex = 0
  let simTime = 0
  let stopCalls = 0
  const executedActions: SimAction[] = []
  const stopListeners = new Set<(sel: { entityIds?: string[]; actionId?: string; expectedGeneration?: number }) => void>()

  const description: RobotDescription = {
    entityId: robotId,
    expectedGeneration: generation,
    modelVersion: 'mock-v1',
    collisionContextVersion: 'col-v1',
    controlledJointNames: ['j1', 'j2', 'finger'],
    joints: [
      { name: 'j1', type: 'hinge', unit: 'rad', range: [-1.5, 1.5], actuator: 'a1', controlMode: 'position' },
      { name: 'j2', type: 'hinge', unit: 'rad', range: [-1.2, 1.2], actuator: 'a2', controlMode: 'position' },
      { name: 'finger', type: 'slide', unit: 'm', range: [0, 0.08], actuator: 'ag', controlMode: 'position' },
    ],
    capabilities: [
      { kind: 'joint', available: true, jointNames: ['j1', 'j2'] },
      { kind: 'gripper', available: true, jointNames: ['finger'] },
    ],
  }

  const world: WorldHandle = {
    worldId,
    sceneId: 'scene-stream',
    appliedSceneRevision: 0,
    worldGeneration: generation,
    engineId: 'mujoco',
    engineVersion: '3.13.0',
    status: 'running',
    clock,
  }

  const sim = {
    async listWorlds() { return [{ ...world, worldGeneration: generation }] },
    async open() { throw new Error('unused') },
    async sync() { throw new Error('unused') },
    async close() { throw new Error('unused') },
    async pause() { throw new Error('unused') },
    async resume() { throw new Error('unused') },
    async step() { throw new Error('unused') },
    async describe() { return description },
    async observe(_w: string, _sel?: unknown): Promise<Frame> {
      return {
        worldId,
        generation,
        frameId: `f-${stepIndex}`,
        sceneRevision: 0,
        stepIndex,
        simTime,
        entities: [{
          entityId: robotId,
          transform: { position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] },
          joints: {
            names: ['j1', 'j2', 'finger'],
            positions: [positions[0]!, positions[1]!, gripperPos],
            velocities: [0, 0, 0],
          },
        }],
      }
    },
    async execute(_w: string, action: SimAction): Promise<ActionReceipt> {
      if (options.stepDelayMs) await new Promise(r => setTimeout(r, options.stepDelayMs))
      executedActions.push(action)
      if (action.expectedGeneration !== generation) {
        return { actionId: action.actionId, worldId, generation, status: 'failed', reason: 'STALE_GENERATION' }
      }
      if (action.kind === 'trajectory') {
        const pt = action.points[action.points.length - 1]!
        for (let i = 0; i < action.jointNames.length; i++) {
          const name = action.jointNames[i]!
          const target = pt.positions[i]!
          if (name === 'j1') positions[0] = positions[0]! + (target - positions[0]!) * 0.85
          if (name === 'j2') positions[1] = positions[1]! + (target - positions[1]!) * 0.85
        }
        stepIndex += 10
        simTime += pt.timeS
      } else if (action.kind === 'control') {
        for (let i = 0; i < action.jointNames.length; i++) {
          const name = action.jointNames[i]!
          const target = action.positions[i]!
          if (name === 'j1') positions[0] = target
          if (name === 'j2') positions[1] = target
        }
        stepIndex += action.stepCount
        simTime += action.stepCount * 0.002
      } else if (action.kind === 'gripper') {
        gripperPos = action.widthM
        stepIndex += 20
        simTime += action.durationS
      }
      return { actionId: action.actionId, worldId, generation, status: 'completed' }
    },
    async stop() {
      stopCalls += 1
      return { stopped: true as const, stepIndex, receipts: [] as ActionReceipt[] }
    },
    subscribeStops(_w: string, listener: (sel: { entityIds?: string[]; actionId?: string; expectedGeneration?: number }) => void) {
      stopListeners.add(listener)
      return () => { stopListeners.delete(listener) }
    },
  } as unknown as SimWorlds

  return {
    sim,
    worldId,
    robotId,
    executedActions,
    getStopCalls: () => stopCalls,
    setGeneration: (next: number) => { generation = next },
    setGripperMeasured: (w: number) => { gripperPos = w },
    emitExternalStop: () => { for (const l of stopListeners) l({ entityIds: [robotId], expectedGeneration: generation }) },
    getPositions: () => [...positions],
  }
}

test('bounded-jerk OTG stays C2 smooth, respects velocity/acc/jerk/range limits, and smoothly redirects mid-flight', () => {
  let state: OtgAxisState = { position: 0, velocity: 0, acceleration: 0 }
  const limits = { maxVelocity: 1.2, maxAcceleration: 4.0, maxJerk: 30.0, range: [-1.0, 1.0] as const }
  const dt = 0.02

  // Accelerate toward +0.8 for 20 ticks (0.4s)
  for (let i = 0; i < 20; i++) {
    const prevAcc = state.acceleration
    const prevVel = state.velocity
    const res = stepBoundedJerkOtg(state, 0.8, dt, limits)
    state = res.state
    expect(Math.abs(state.velocity)).toBeLessThanOrEqual(limits.maxVelocity + 1e-9)
    expect(Math.abs(state.acceleration)).toBeLessThanOrEqual(limits.maxAcceleration + 1e-9)
    expect(Math.abs(state.acceleration - prevAcc)).toBeLessThanOrEqual(limits.maxJerk * dt + 1e-6)
    expect(Math.abs(state.velocity - prevVel)).toBeLessThanOrEqual(limits.maxAcceleration * dt + 1e-6)
    expect(state.position).toBeGreaterThanOrEqual(-1.0)
    expect(state.position).toBeLessThanOrEqual(1.0)
  }
  expect(state.velocity).toBeGreaterThan(0.2)

  // Mid-flight redirect to -0.6 while moving positively!
  const velBeforeRedirect = state.velocity
  let settled = false
  for (let i = 0; i < 250; i++) {
    const prevAcc = state.acceleration
    const res = stepBoundedJerkOtg(state, -0.6, dt, limits)
    state = res.state
    expect(Math.abs(state.acceleration - prevAcc)).toBeLessThanOrEqual(limits.maxJerk * dt + 1e-6)
    if (i === 0) {
      // Continuity: does not teleport velocity to negative in 1 tick
      expect(Math.abs(state.velocity - velBeforeRedirect)).toBeLessThanOrEqual(limits.maxAcceleration * dt + 1e-6)
    }
    if (res.settled) { settled = true; break }
  }
  expect(settled).toBe(true)
  expect(Math.abs(state.position - (-0.6))).toBeLessThanOrEqual(0.015)

  // Range clamp check: out-of-range target +5.0 clamps cleanly at +1.0
  for (let i = 0; i < 200; i++) {
    state = stepBoundedJerkOtg(state, 5.0, dt, limits).state
    expect(state.position).toBeLessThanOrEqual(1.0)
  }
  expect(Math.abs(state.position - 1.0)).toBeLessThanOrEqual(0.015)
})

test('applyVisualServoDelta enforces deadband, per-step clamp, and joint range bounds', () => {
  const ranges: Array<readonly [number, number] | undefined> = [[-1, 1], [-0.5, 0.5]]
  const tiny = applyVisualServoDelta([0.2, 0.1], [0.001, -0.002], ranges, { deadband: 0.005, maxStepCorrection: 0.05 })
  expect(tiny.applied).toBe(false)
  expect(tiny.nextTargets).toEqual([0.2, 0.1])

  const clamped = applyVisualServoDelta([0.98, -0.1], [0.4, -0.3], ranges, { deadband: 0.005, maxStepCorrection: 0.05 })
  expect(clamped.applied).toBe(true)
  expect(clamped.nextTargets[0]).toBeCloseTo(1.0, 6)
  expect(clamped.nextTargets[1]).toBeCloseTo(-0.15, 6)
})

test('full-duplex start-early + mid-flight redirect + push + zero-oracle visual servo + stop lifecycle', async () => {
  const mock = createMockSim({ stepDelayMs: 4 })
  const registry = new RealtimeStreamRegistry()
  let visualCalls = 0

  const started = await registry.start(
    'sess-a',
    mock.sim,
    {
      worldId: mock.worldId,
      robotId: mock.robotId,
      partialJointVector: true,
      expectedGeneration: 1,
      target: { kind: 'joint', positions: [0.9, -0.7], label: 'reach-initial' },
      limits: {
        maxVelocity: 2.0,
        maxAcceleration: 10.0,
        maxJerk: 80.0,
        tickDtS: 0.02,
        keepAliveWhileIdle: true,
        idleTimeoutMs: 2000,
      },
      visualServo: { everyTicks: 3, deadband: 0.005, maxStepCorrection: 0.05 },
    },
    async ({ worldId, generation, stepIndex }) => {
      visualCalls += 1
      if (visualCalls === 1) {
        return { worldId, generation, stepIndex, jointDelta: [0.02, 0], source: 'wrist-cam:frame-1' }
      }
      return null
    },
  )

  expect(started.state).toBe('running')
  expect(started.zeroOracle).toBe(true)
  expect(started.jointNames).toEqual(['j1', 'j2'])

  // Wait a few ticks so the robot is actively moving toward [0.9, -0.7]
  await new Promise(r => setTimeout(r, 45))
  const mid = registry.status('sess-a', started.streamId)
  expect(mid.tickCount).toBeGreaterThan(0)
  expect(mid.currentPositions[0]!).toBeGreaterThan(0)

  // Mid-flight redirect! Preempt to [-0.4, 0.5] and append a gripper push phase
  const redirected = registry.redirect('sess-a', {
    streamId: started.streamId,
    target: { kind: 'joint', positions: [-0.4, 0.5], label: 'redirected-place' },
  })
  expect(redirected.redirectCount).toBe(1)
  expect(redirected.activePhaseLabel).toBe('redirected-place')

  // Full-duplex push while moving!
  const pushed = registry.push('sess-a', {
    streamId: started.streamId,
    chunks: [{ kind: 'gripper', widthM: 0.03, durationS: 0.1, label: 'release' }],
  })
  expect(pushed.queueLength).toBe(1)

  // Wait until the stream finishes redirected joint + pushed gripper and enters holding
  for (let i = 0; i < 80; i++) {
    const s = registry.status('sess-a', started.streamId)
    if (s.state === 'holding' && s.completedPhases >= 2) break
    await new Promise(r => setTimeout(r, 25))
  }
  const held = registry.status('sess-a', started.streamId)
  expect(held.completedPhases).toBeGreaterThanOrEqual(2)
  expect(held.lastRedirectLatencyMs).not.toBeNull()
  expect(held.visualCorrectionCount).toBeGreaterThanOrEqual(1)
  expect(held.lastVisualSource).toBe('wrist-cam:frame-1')
  expect(Math.abs(held.currentPositions[0]! - (-0.4))).toBeLessThan(0.05)
  expect(Math.abs(held.currentPositions[1]! - 0.5)).toBeLessThan(0.05)

  // Verify partialJointVector: true was sent on trajectory actions (preserving gripper ctrl!)
  const trajAction = mock.executedActions.find(a => a.kind === 'trajectory')
  expect(trajAction && trajAction.kind === 'trajectory' && trajAction.partialJointVector).toBe(true)

  // Cross-session isolation: sess-b cannot read or stop sess-a's stream
  expect(() => registry.status('sess-b', started.streamId)).toThrow('REALTIME_STREAM_NOT_FOUND')

  // Explicit stop halts cleanly and calls sim.stop without closing the world
  const stopped = await registry.stop('sess-a', started.streamId, 'TEST_DONE')
  expect(stopped.state).toBe('stopped')
  expect(stopped.stopReason).toBe('TEST_DONE')
  expect(mock.getStopCalls()).toBe(1)
  await registry.disposeAll()
})

test('empty-grasp detection transitions stream to recovery-required instead of faking grasp success', async () => {
  const mock = createMockSim({ gripperWidthM: 0.0005 })
  const registry = new RealtimeStreamRegistry()

  const started = await registry.start('sess-g', mock.sim, {
    worldId: mock.worldId,
    robotId: mock.robotId,
    partialJointVector: true,
    expectedGeneration: 1,
    target: { kind: 'gripper', widthM: 0.0005, durationS: 0.05, emptyGraspThresholdM: 0.003, label: 'close-grasp' },
    queue: [{ kind: 'joint', positions: [0.3, 0.3], label: 'should-be-cleared-on-empty-grasp' }],
    limits: { keepAliveWhileIdle: false, maxTicks: 100 },
  })
  const finalStatus = await registry.wait('sess-g', started.streamId)
  expect(finalStatus.state).toBe('recovery-required')
  expect(finalStatus.graspAnomaly?.kind).toBe('empty-grasp')
  expect(finalStatus.queueLength).toBe(0)
  await registry.disposeAll()
})

test('Cordis plugin registers all 5 realtime_stream_* tools and commands and disposes cleanly', async () => {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Commands)
  const mock = createMockSim()
  const simService: SimService = { forSession: () => mock.sim, dispose: async () => undefined }
  ctx.reflect.provide('sim', simService as never)

  const registry = applyRealtimeStream(ctx)
  const toolNames = ctx.tools.getAll().map(t => t.name)
  for (const name of [
    'realtime_stream_start',
    'realtime_stream_redirect',
    'realtime_stream_push',
    'realtime_stream_status',
    'realtime_stream_stop',
  ]) {
    expect(toolNames).toContain(name)
  }

  // Reject stale generation
  await expect(registry.start('sess-stale', mock.sim, {
    worldId: mock.worldId,
    robotId: mock.robotId,
    partialJointVector: true,
    expectedGeneration: 99,
    target: { kind: 'joint', positions: [0.1, 0.1] },
  })).rejects.toThrow('STALE_GENERATION')

  await ctx.fiber.dispose()
})
