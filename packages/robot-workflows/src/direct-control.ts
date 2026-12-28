import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import type { ControlProgress, ControlRunReceipt, ControlSequence } from '../../sim-contract/src/control-sources.ts'
import { compileGaitIntent } from './gait-intent.ts'
import { afterMotionBegins, assertGaitGoal, nextMotion, previewMotion } from './async-plan.ts'
import { basePose, movementLabel, permitsRepeat, recordEvent, recordReceipt, trackProgress, validateMission, validateWindow } from './direct-mission.ts'
import { validateSupervisor } from './canvas-supervisor.ts'
import type { SimWorlds } from '../../sim-contract/src/index.ts'
import { RealtimeStreamRegistry, gripperJointNamesOf, readObservedJoints } from './realtime-stream.ts'
import {
  compileProgram,
  localProgram,
  resolvePose,
  stopIntent,
  DIRECT_MAX_DECISIONS,
  DIRECT_MAX_SECONDS,
  DIRECT_MAX_STEPS,
  type ControlProfile,
  type ControlTarget,
  type DirectStatus,
  type Primitive,
  type RobotFeedback,
} from './direct-program.ts'

type ModelStep = Extract<Primitive, { op: 'vla' | 'policy' }>
export interface DirectPorts {
  sessionId: string
  sim: SimWorlds
  assertWritable(): void
  checkBinding(): Promise<void>
  checkSource(kind: ModelStep['op']): Promise<void>
  runSource(step: ModelStep, signal: AbortSignal, sequence?: ControlSequence, onProgress?: (p: ControlProgress) => void): Promise<ControlRunReceipt>
  tcp(delta: [number, number, number], signal: AbortSignal): Promise<void>
  decide?(state: DirectStatus, signal: AbortSignal): Promise<string>
  assertRoute?(): void
  route?: string
}
export type DirectOwner = DirectStatus['owner']
const key = (t: ControlTarget) => [t.sceneId, t.worldId, t.expectedGeneration, t.expectedRevision, t.entityId]
export const sameControlTarget = (a: ControlTarget, b: ControlTarget) => key(a).every((x, i) => x === key(b)[i])
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** 一次加载固定一个世界代次和一个机器人，运行只占用已有原生 Job 和流式执行器。 */
export class DirectController {
  private streamId?: string
  private intentAbort = new AbortController()
  private stopTask?: Promise<unknown>
  private done?: Promise<DirectStatus>
  private next?: Primitive[]
  private redirected?: { intent: number; step: Primitive }
  private readonly session: string
  private readonly sim: SimWorlds
  private readonly state: DirectStatus
  private readonly names: string[]

  private constructor(
    private readonly ports: DirectPorts,
    private readonly streams: RealtimeStreamRegistry,
    state: DirectStatus,
  ) {
    this.state = state
    this.names = state.joints.map((j) => j.name)
    this.session = ports.sessionId
    this.sim = ports.sim
  }

  static async load(
    ports: DirectPorts,
    streams: RealtimeStreamRegistry,
    target: ControlTarget,
    profile: ControlProfile,
    owner: DirectOwner,
  ) {
    validateMission(profile, owner)
    if (profile.mission) profile = structuredClone(profile)
    const { worldId, entityId, expectedGeneration } = target
    ports.assertWritable()
    if (profile.supervisor !== undefined || profile.wam !== undefined) {
      const { supervisor, wam } = profile
      if (!profile.policy) throw Error('DIRECT_POLICY_NOT_BOUND')
      if (supervisor !== undefined && (!supervisor || typeof supervisor.focus !== 'string' ||
        supervisor.focus.length > 1024 || Object.keys(supervisor).some(k => !['source','preset','settings','focus'].includes(k))))
        throw Error('DIRECT_SUPERVISOR_INVALID')
      if (wam !== undefined && (!wam || Object.keys(wam).some(k => !['source', 'preset', 'settings'].includes(k))))
        throw Error('DIRECT_WAM_INVALID')
      validateSupervisor(supervisor,wam)
    }
    await ports.checkBinding()
    if (profile.policy) await ports.checkSource('policy')
    if (profile.vla) await ports.checkSource('vla')
    if ((profile.planner === 'session' || profile.vision) && !ports.decide) throw Error('DIRECT_MODEL_REQUIRED')
    const desc = await ports.sim.describe(worldId, entityId)
    if (desc.entityId !== entityId || desc.expectedGeneration !== expectedGeneration)
      throw Error('DIRECT_INSTANCE_MISMATCH')
    const grip = gripperJointNamesOf(desc)
    if (desc.controller?.controlMode === 'official-controller' && !profile.vla)
      throw Error('DIRECT_OFFICIAL_VLA_REQUIRED')
    // 官方环境采用 OSC 动作而非关节轨迹。只能使用经匹配的 VLA 路径。
    const joints = (desc.controller?.controlMode === 'official-controller' ? [] : desc.controlledJointNames)
      .filter((name) => !grip.includes(name))
      .map((name) => {
        const j = desc.joints.find((row) => row.name === name)
        if (!j) throw Error('DIRECT_JOINT_DESCRIPTION_MISSING: ' + name)
        return { name, unit: j.unit, range: j.range }
      })
    if (!joints.length && !profile.vla && !profile.policy) throw Error('DIRECT_NO_JOINTS')
    const feedback = await observe(
      ports.sim,
      target,
      joints.map((j) => j.name), Boolean(profile.mission),
    )
    const state: DirectStatus = {
      ...target,
      controlId: randomUUID(),
      owner,
      joints,
      gripper: grip.length > 0,
      profile,
      route: ports.route,
      home: [...feedback.positions],
      feedback,
      phase: 'loaded',
      focus: '',
      intent: 0,
      step: 0,
      decisions: 0,
      history: [],
    }
    if (profile.program?.trim()) {
      const compiled = compileProgram(profile.program, state)
      if (compiled.reduce((sum, op) => sum + ('seconds' in op ? op.seconds : 0), 0) > DIRECT_MAX_SECONDS)
        throw Error('DIRECT_TIME_LIMIT')
    }
    await ports.checkBinding()
    return new DirectController(ports, streams, state)
  }

  get active() {
    return this.state.phase === 'running' || this.state.phase === 'stopping'
  }
  get id() {
    return this.state.controlId
  }
  get owner() {
    return this.state.owner
  }
  ownsStream(id: string) {
    return this.active && id === this.streamId
  }
  matches(t: ControlTarget) {
    return sameControlTarget(this.state, t)
  }
  status() {
    const s = structuredClone(this.state)
    if (this.streamId) {
      const stream = this.streams.status(this.session, this.streamId)
      s.goal = stream.targetPositions
      s.feedback = {
        ...s.feedback,
        positions: stream.currentPositions,
        stepIndex: stream.stepIndex ?? s.feedback.stepIndex,
        simTime: stream.simTime ?? s.feedback.simTime,
        velocities: stream.currentVelocities ?? undefined,
        frameId: stream.frameId,
      }
      if (stream.lastRedirectLatencyMs !== null) s.redirectMs = stream.lastRedirectLatencyMs
    }
    return s
  }
  private log(text: string) {
    this.state.history = [...this.state.history.slice(-7), text.slice(0, 240)]
  }

  /** 新的人类重点替换整个旧计划。旧推理即使忽略取消并迟到，也无权提交下一步。 */
  private plan(focus: string, owner: DirectOwner) {
    if (typeof focus !== 'string' || focus.length > 4096) throw Error('DIRECT_FOCUS_INVALID')
    const { policy, vla, live, mission } = this.state.profile
    validateMission(this.state.profile, owner)
    if (policy) assertGaitGoal(focus, live?.query)
    if (mission && !this.active) {
      if (!focus.trim()) throw Error('DIRECT_FOCUS_REQUIRED')
      return { steps: undefined, source: 'model' as const }
    }
    // 明确、完整的人工行走命令才能走本地编译。视觉和条件判断仍交给所选会话模型。
    const gait = owner === 'human' && policy && !vla && !/观察|反馈|图像|判断|画面/.test(focus)
      ? compileGaitIntent(focus) : undefined
    if (gait) return { steps: compileProgram(gait, this.state), source: 'local-gait' as const }
    const local = localProgram(focus, this.state)
    if (local) return { steps: compileProgram(local, this.state), source: undefined }
    if (!focus.trim() || !this.ports.decide)
      throw Error('DIRECT_FOCUS_UNRECOGNIZED: 输入关节目标、回到起点、摆动，或启用会话模型')
    return { steps: undefined, source: 'model' as const }
  }
  private startPlan(focus: string, owner: DirectOwner) {
    if (this.active) throw Error('DIRECT_ALREADY_RUNNING')
    this.ports.assertWritable()
    return this.plan(focus, owner)
  }
  validateStart(focus: string, owner: DirectOwner = this.owner) {
    return this.startPlan(focus, owner).steps
  }

  run(focus: string, owner: DirectOwner) {
    if (stopIntent(focus)) throw Error('DIRECT_STOP_IS_NOT_A_GOAL')
    const plan = this.startPlan(focus, owner)
    this.next = plan.steps
    this.intentAbort = new AbortController()
    this.stopTask = undefined
    this.redirected = undefined
    Object.assign(this.state, {
      phase: 'running',
      owner,
      focus,
      intent: this.state.intent + 1,
      intentSource: plan.source,
      pendingCall: undefined,
      missionProgress: undefined,
      step: 0,
      decisions: 0,
      lastError: undefined,
      lastPolicyRun: undefined,
      sourceResult: undefined,
      current: undefined,
      goal: undefined,
      stopReason: undefined,
      redirectMs: undefined,
      history: [],
      lastProgram: undefined,
      completedCalls: [],
    })
    this.log(focus || 'run()')
    recordEvent(this.state, owner === 'human' ? 'human' : 'S2', 'goal', owner === 'human' ? '收到人工目标' : '收到代理目标')
    this.done = this.loop()
    return this.done
  }

  setJob(id: string) {
    this.state.jobId = id
  }

  async steer(focus: string, owner: DirectOwner) {
    if (stopIntent(focus)) return this.stop('USER_STOP')
    if (this.state.phase !== 'running') throw Error('DIRECT_NOT_RUNNING')
    if (this.state.owner === 'human' && owner !== 'human') throw Error('DIRECT_HUMAN_PRIORITY')
    this.ports.assertWritable()
    let plan: ReturnType<DirectController['plan']>
    try {
      if (!focus.trim()) throw Error('DIRECT_FOCUS_REQUIRED')
      plan = this.plan(focus, owner)
    } catch (error) {
      // 人工修正无法解读时先撤销旧目标，绝不沿旧任务继续运动。
      if (owner === 'human') await this.stop('INVALID_OVERRIDE')
      throw error
    }
    const id = this.streamId
    const s = this.state
    const next = plan.steps
    s.intent++
    s.intentSource = plan.source
    s.pendingCall = undefined
    s.focus = focus
    s.missionProgress = undefined
    s.sourceResult = undefined
    s.lastPolicyRun = undefined
    s.owner = owner
    s.goal = undefined
    s.lastProgram = undefined
    s.completedCalls = []
    this.redirected = undefined
    this.next = next
    this.intentAbort.abort()
    this.intentAbort = new AbortController()
    this.log('↳ ' + focus)
    recordEvent(s, owner === 'human' ? 'human' : 'S2', 'goal', owner === 'human' ? '收到人工改令，撤销上一目标' : '代理更新目标')
    if (id) {
      const stream = this.streams.status(this.session, id)
      const step = next?.[0]
      if (
        step &&
        stream.state === 'running' &&
        stream.activePhaseKind === 'joint' &&
        ['move', 'shift', 'home', 'pose'].includes(step.op)
      ) {
        try {
          const positions = resolvePose(step, s, { ...s.feedback, positions: stream.currentPositions })!
          this.streams.redirect(this.session, {
            streamId: id,
            expectedGeneration: s.expectedGeneration,
            target: { kind: 'joint', positions },
            replaceQueue: true,
          })
          this.redirected = { intent: s.intent, step }
          next!.shift()
          s.goal = positions
          s.current = step.op
          return this.status()
        } catch (error) {
          await this.stop('REDIRECT_FAILED')
          throw error
        }
      }
      this.stopTask = this.streams.stop(this.session, id, 'NEW_INTENT')
    }
    return this.status()
  }

  cancel(reason: string) {
    if (this.state.phase !== 'running') return
    this.redirected = undefined
    this.state.phase = 'stopping'
    this.state.stopReason = reason
    recordEvent(this.state, reason === 'USER_STOP' ? 'human' : 'S2', 'stop', '请求停止，等待当前控制释放')
    this.state.pendingCall = undefined
    this.intentAbort.abort(new Error(reason))
    this.next = undefined
    if (this.streamId) this.stopTask = this.streams.stop(this.session, this.streamId, reason)
  }
  async stop(reason: string) {
    this.cancel(reason)
    await this.done
    return this.status()
  }

  private async decide(signal: AbortSignal, motion?: Promise<void>) {
    // 已取消的只读推理即使晚返回也不得写回，人工改令无需等待供应商超时。
    let cancel: () => void = () => {}
    const interrupted = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
    })
    try {
      signal.throwIfAborted()
      const request = async () => {
        // 预取的只读快照也受同一取消信号约束。慢观测不得拖住改令，或覆盖下一条指令的反馈。
        const state = this.status()
        if (motion) {
          await afterMotionBegins(this.sim, state, signal, motion)
          signal.throwIfAborted()
          let frame = await this.sample(signal)
          if (frame.stepIndex === state.feedback.stepIndex) {
            await motion
            frame = await this.sample(signal)
          }
          signal.throwIfAborted()
          if (frame.stepIndex <= state.feedback.stepIndex) throw Error('DIRECT_STALE_FRAME')
          state.feedback = frame
        }
        this.ports.assertRoute?.()
        recordEvent(this.state, 'S2', 'observe', '物理步 ' + state.feedback.stepIndex + '，仿真时间 ' + state.feedback.simTime.toFixed(3) + ' 秒', state.decisions)
        return this.ports.decide!(state, signal)
      }
      return await Promise.race([request(), interrupted])
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  private async sample(signal: AbortSignal) {
    signal.throwIfAborted()
    this.ports.assertWritable()
    await this.ports.checkBinding()
    const frame = await observe(this.sim, this.state, this.names, Boolean(this.state.profile.mission))
    signal.throwIfAborted()
    return frame
  }
  private async read(signal: AbortSignal) {
    const frame = await this.sample(signal)
    signal.throwIfAborted()
    this.state.feedback = frame
  }

  private async runStep(step: Primitive, signal: AbortSignal) {
    const s = this.state
    signal.throwIfAborted()
    s.current = step.op
    s.step++
    if (s.profile.mission) validateWindow(step)
    if (s.step > (s.profile.mission?.maxRounds ?? DIRECT_MAX_STEPS)) throw Error('DIRECT_STEP_LIMIT')
    const positions = resolvePose(step, s, s.feedback)
    s.goal = positions
    if (step.op === 'wait') await pause(step.seconds * 1000, undefined, { signal })
    else if (step.op === 'policy' || step.op === 'vla') {
      // 在同一物理时钟里切换速度，不在策略窗口之间重建推理器、清空步态或重置机体。
      let sequence: ControlSequence | undefined
      const continuous = s.intentSource === 'local-gait' && this.next?.[0]?.op === 'policy'
      if (step.op === 'policy' && (s.profile.supervisor || s.profile.wam || s.profile.live || s.profile.mission || continuous)) {
        const windows = [step]
        while (this.next?.[0]?.op === 'policy') windows.push(this.next.shift() as typeof step)
        if (s.profile.mission) windows.forEach(validateWindow)
        if (s.step + windows.length - 1 > (s.profile.mission?.maxRounds ?? DIRECT_MAX_STEPS)) throw Error('DIRECT_STEP_LIMIT')
        sequence = {
          ...(s.profile.mission && !s.profile.live && !s.profile.wam && s.intentSource === 'model'
            ? { continuation: s.controlId + '.' + s.intent } : {}),
          ...(s.profile.live ? { live:s.profile.live } : {}),
          supervisor:s.profile.supervisor,
          wam:s.profile.wam,
          segments:windows.map(w=>({seconds:w.seconds,vx:w.command[0]!,vy:w.command[1]!,yaw:w.command[2]!})),
        }
      }
      const intent = s.intent, round = s.decisions
      let listening = true, cycles = 0, samples = 0, predictions = 0, lastStep = s.feedback.stepIndex
      const report = (p: ControlProgress) => {
        if (!listening || signal.aborted || s.phase !== 'running' || s.intent !== intent ||
            !Number.isSafeInteger(p.controls) || p.controls <= cycles ||
            !Number.isSafeInteger(p.stepIndex) || p.stepIndex <= lastStep) return
        cycles = p.controls
        lastStep = p.stepIndex
        recordEvent(s, step.op === 'vla' ? 'VLA' : 'S0', 'feedback',
          '进度 · ' + cycles + ' 个控制周期，物理步 ' + p.stepIndex, round)
        if (sequence?.live && p.visualSamples !== undefined && Number.isSafeInteger(p.visualSamples) && p.visualSamples > samples) {
          samples = p.visualSamples
          const holds = Number.isSafeInteger(p.visualHolds) ? '，保持 ' + p.visualHolds + ' 拍' : ''
          recordEvent(s, 'S1', 'feedback', '采样 ' + samples + ' 次' + holds, round)
        }
        if (sequence?.wam && p.predictions !== undefined && Number.isSafeInteger(p.predictions) && p.predictions > predictions) {
          predictions = p.predictions
          recordEvent(s, 'WAM', 'feedback', '已预测 ' + predictions + ' 次', round)
        }
      }
      let result: ControlRunReceipt
      try {
        result = await this.ports.runSource(step, signal, sequence, report)
      } finally {
        listening = false
      }
      signal.throwIfAborted()
      if (sequence) {
        if (result.segments !== sequence.segments.length) throw Error('DIRECT_POLICY_SEQUENCE_INCOMPLETE')
        s.step += sequence.segments.length - 1
        this.log('S2 · ' + sequence.segments.length + ' 段 · ' + result.controls + ' 周期')
      }
      if (sequence?.live && result.visualSamples !== undefined)
        this.log('S1 · 视觉采样 ' + result.visualSamples + ' 次 · 保持 ' + (result.visualHolds ?? 0) + ' 次 · 到达 ' + (result.visualArrivals ?? 0) + ' 次')
      s.sourceResult = result
      s.lastPolicyRun = result.runId
      if (result.termination === 'timeout' || result.termination === 'check_success') {
        // 任务已终结，禁止继续消费旧队列或在终态世界上发下一条模型指令。
        s.feedback = await observe(this.sim, s, this.names, Boolean(s.profile.mission))
        signal.throwIfAborted()
        this.next = []
        if (result.termination === 'timeout') throw Error('DIRECT_TASK_TIMEOUT')
      }
    } else if (step.op === 'tcp') await this.ports.tcp(step.delta, signal)
    else if (positions || step.op === 'grip') {
      const start = await this.streams.start(
        this.session,
        this.sim,
        {
          worldId: s.worldId,
          robotId: s.entityId,
          expectedGeneration: s.expectedGeneration,
          jointNames: this.names,
          partialJointVector: s.gripper,
          target:
            step.op === 'grip' ? { kind: 'gripper', widthM: step.width } : { kind: 'joint', positions: positions! },
          limits: { keepAliveWhileIdle: false, maxDurationS: 15, maxTicks: 750 },
        },
        undefined,
        () => {
          signal.throwIfAborted()
          this.ports.assertWritable()
        },
      )
      this.streamId = start.streamId
      if (signal.aborted) await this.streams.stop(this.session, start.streamId, 'NEW_INTENT')
      const result = await this.streams.wait(this.session, start.streamId)
      this.streamId = undefined
      if (result.lastRedirectLatencyMs !== null) s.redirectMs = result.lastRedirectLatencyMs
      if (result.state === 'faulted' && result.lastError?.includes('CONTROL_STOP_UNCONFIRMED'))
        throw Error(result.lastError)
      if (result.state !== 'completed') {
        if (signal.aborted && !this.redirected) return
        throw Error(result.lastError ?? result.stopReason ?? 'DIRECT_MOTION_INCOMPLETE')
      }
    }
  }

  private async loop(): Promise<DirectStatus> {
    const s = this.state
    const mission = s.profile.mission
    const maxMs = (mission?.maxSeconds ?? DIRECT_MAX_SECONDS) * 1000
    const deadline = performance.now() + maxMs
    const timeLimit = () => this.cancel(mission ? 'DIRECT_MISSION_TIME_LIMIT' : 'DIRECT_TIME_LIMIT')
    const timer = setTimeout(timeLimit, maxMs)
    let disconnect: (() => void) | undefined
    let prepared: ReturnType<typeof previewMotion> | undefined
    let previousPolicy: { intent: number; seconds: number; command: number[] } | undefined
    let previousShift: { intent: number; joint: string; value: number } | undefined
    try {
      disconnect = this.sim.subscribeStops?.(s.worldId, (sel) => {
        if (sel.expectedGeneration !== undefined && sel.expectedGeneration !== s.expectedGeneration) return
        if (sel.entityIds?.length && !sel.entityIds.includes(s.entityId)) return
        // 动作级停止由各执行器核对 actionId，内部换段不取消上层任务。
        if (!sel.actionId && !this.stopTask) this.cancel('EXTERNAL_SIM_STOP')
      })
      while (s.phase === 'running') {
        const signal = this.intentAbort.signal
        const intent = s.intent
        try {
          await this.read(signal)
          signal.throwIfAborted()
          if (mission && performance.now() >= deadline) { timeLimit(); break }
          const model = !this.next
          if (model) {
            s.current = 'decide'
            let proposal: string
            if (prepared) {
              proposal = await prepared.consume(s)
              prepared = undefined
              signal.throwIfAborted()
              await this.ports.checkSource('policy')
              signal.throwIfAborted()
              this.log('S2 · 异步提议已回读')
            } else {
              if (s.decisions >= (mission?.maxRounds ?? DIRECT_MAX_DECISIONS)) {
                if (!mission) throw Error('DIRECT_DECISION_LIMIT')
                this.cancel('DIRECT_MISSION_ROUND_LIMIT')
                break
              }
              s.decisions++
              proposal = await this.decide(signal)
            }
            signal.throwIfAborted()
            this.ports.assertRoute?.()
            if (mission && performance.now() >= deadline) { timeLimit(); break }
            if (mission && proposal.trim() === 'stop()') { this.cancel('DIRECT_MODEL_REQUESTED_STOP'); break }
            if (proposal.trim() === 'done()') {
              this.log('S2 · done()')
              recordEvent(s, 'S2', 'plan', '模型建议结束当前计划，任务结果以实际观测为准')
              break
            }
            // 推理期间世界仍在运行。提交前再核对写权限、代次与真实姿态。
            await this.read(signal)
            signal.throwIfAborted()
            this.ports.assertRoute?.()
            let steps: Primitive[]
            try {
              steps = compileProgram(proposal, s)
            } catch (error) {
              throw Error(message(error).match(/^DIRECT_[A-Z_]+/)?.[0] ?? 'DIRECT_MODEL_INVALID_OUTPUT')
            }
            // 每次模型决策最多一个原语，下一轮必须重新读回。
            if (steps.length !== 1) throw Error('DIRECT_ONE_STEP_REQUIRED')
            // 模型重放相对位移会逐次累加。人类明确提供的 S0 程序仍可有限重复。
            if (/[\r\n]/.test(proposal.trim())) throw Error('DIRECT_MODEL_EXTRA_OUTPUT')
            const proposed = steps[0]!
            if (mission) validateWindow(proposed)
            if (proposed.op === 'shift') {
              if (
                previousShift?.intent === intent &&
                previousShift.joint === proposed.joint &&
                previousShift.value === proposed.value
              )
                throw Error('DIRECT_REPEATED_DELTA')
              previousShift = { intent, joint: proposed.joint, value: proposed.value }
            } else previousShift = undefined
            // 视觉模型可能把已经完成的速度窗口当成新动作。按编译后的数值比较，
            // 只约束同一重点内相邻的移动决策，保留人工 S0 的显式重复和原地站稳。
            if (proposed.op === 'policy' && proposed.command.some((v) => v !== 0)) {
              if (
                !permitsRepeat(s) && previousPolicy?.intent === intent &&
                previousPolicy.seconds === proposed.seconds &&
                proposed.command.every((v, i) => v === previousPolicy!.command[i])
              )
                throw Error('DIRECT_REPEATED_POLICY')
              previousPolicy = { intent, seconds: proposed.seconds, command: proposed.command.slice() }
            } else previousPolicy = undefined
            s.lastProgram = mission && proposed.op === 'policy' ? 'policy(' + [proposed.seconds, ...proposed.command].join(',') + ')' : proposal
            this.next = steps
          }
          const step = this.next!.shift()
          if (!step) break
          if (mission && performance.now() >= deadline) { timeLimit(); break }
          const prior = s.feedback
          if (mission && step.op === 'policy' && step.command.some(v => v !== 0) && !prior.basePose)
            throw Error('DIRECT_MISSION_POSE_UNAVAILABLE')
          const round = s.decisions
          const expected = model ? nextMotion(s, step) : undefined
          const label = movementLabel(step)
          recordEvent(s, 'S2', 'plan', (model ? '模型提议已校验 · ' : '本地指令已校验 · ') + label, round)
          recordEvent(s, step.op === 'vla' ? 'VLA' : 'S0', 'act', '提交执行 · ' + label, round)
          const motion = this.runStep(step, signal)
          if (expected) {
            s.decisions++
            s.pendingCall = s.lastProgram
            this.log('S2 · 执行中预取下一段')
            prepared = previewMotion(signal, intent, expected, abort => this.decide(abort, motion))
          }
          try {
            await motion
          } finally {
            if (s.intent === intent) s.pendingCall = undefined
          }
          if (this.redirected && this.redirected.intent === s.intent) {
            this.log('S0 · ' + this.redirected.step.op)
            this.redirected = undefined
            continue
          }
          signal.throwIfAborted()
          if (mission) {
            await this.read(signal)
            signal.throwIfAborted()
            trackProgress(s, step, prior, model)
          }
          recordReceipt(s, step, round)
          if (model && s.lastProgram) s.completedCalls = [...(s.completedCalls ?? []).slice(mission ? -11 : 0), s.lastProgram.slice(0, 240)]
          this.log('S0 · ' + (model ? s.lastProgram : step.op))
          if (s.sourceResult?.termination === 'check_success') break
          if (model && mission && (s.missionProgress?.stalled ?? 0) >= 3) {
            this.cancel('DIRECT_MISSION_STALLED')
            break
          }
          if (model) this.next = undefined
        } catch (error) {
          prepared?.discard()
          prepared = undefined
          if (message(error).includes('CONTROL_STOP_UNCONFIRMED')) throw error
          if (s.intent !== intent && !this.redirected) continue
          if (signal.aborted && !this.redirected) break
          if (mission && message(error) === 'DIRECT_MODEL_REQUESTED_STOP') { this.cancel('DIRECT_MODEL_REQUESTED_STOP'); break }
          throw error
        } finally {
          if (this.stopTask) {
            await this.stopTask
            this.stopTask = undefined
          }
        }
      }
      if (s.phase === 'running') {
        s.phase = 'completed'
        recordEvent(s, 'S2', 'stop', '控制流程结束，请核对任务结果')
      } else {
        s.phase = 'stopped'
        // 已取消的最后一帧不一定是停止后的姿态，必须在停止回执落定后再读一次。
        try {
          s.feedback = await observe(this.sim, s, this.names, Boolean(s.profile.mission))
        } catch (error) {
          s.lastError = 'DIRECT_FINAL_OBSERVATION_UNAVAILABLE: ' + message(error)
        }
        const stopText = s.stopReason === 'DIRECT_MISSION_STALLED' ? '连续三轮未取得进展，已停止' :
          s.stopReason === 'DIRECT_MISSION_TIME_LIMIT' ? '已到任务时间上限，已停止' :
          s.stopReason === 'DIRECT_MISSION_ROUND_LIMIT' ? '已到模型决策轮数上限，已停止' :
          s.stopReason === 'DIRECT_MODEL_REQUESTED_STOP' ? '模型请求停止，控制已释放' : '控制已停止'
        recordEvent(s, 'S2', 'stop', stopText)
      }
    } catch (error) {
      s.phase = 'failed'
      s.lastError = message(error).slice(0, 600)
      recordEvent(s, 'S2', 'error', '控制中断，请检查最近的执行回执及错误状态')
    } finally {
      prepared?.discard()
      s.pendingCall = undefined
      clearTimeout(timer)
      disconnect?.()
      s.current = undefined
      this.streamId = undefined
      s.goal = undefined
    }
    return this.status()
  }
}

async function observe(sim: SimWorlds, t: ControlTarget, names: string[], mission = false): Promise<RobotFeedback> {
  const frame = await sim.observe(t.worldId, { entityIds: [t.entityId], sensors: true, contacts: true })
  if (
    frame.worldId !== t.worldId ||
    frame.generation !== t.expectedGeneration ||
    frame.sceneRevision !== t.expectedRevision
  )
    throw Error('DIRECT_STALE_FRAME')
  const entity = frame.entities.find((e) => e.entityId === t.entityId)
  if (!entity) throw Error('DIRECT_INSTANCE_MISMATCH')
  const joints = entity.joints
  const velocities = names.map((n) => joints?.velocities?.[joints.names.indexOf(n)])
  return {
    ...(mission ? {basePose: basePose(entity.transform)} : {}),
    frameId: frame.frameId,
    stepIndex: frame.stepIndex,
    simTime: frame.simTime,
    positions: names.length ? readObservedJoints(frame, t.entityId, names) : [],
    ...(velocities.every((v) => typeof v === 'number' && Number.isFinite(v))
      ? { velocities: velocities as number[] }
      : {}),
    ...(Array.isArray(frame.contacts) ? { contacts: frame.contacts.length } : {}),
  }
}
