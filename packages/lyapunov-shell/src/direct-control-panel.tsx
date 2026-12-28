import { useEffect, useRef, useState } from 'react'
import type { Translate } from './entity-editor.tsx'
import type { PolicyPanelPorts } from './policy-panel-action.ts'
import {
  DIRECT_MAX_SECONDS,
  DIRECT_MAX_STEPS,
  DIRECT_MAX_DECISIONS,
  stopIntent,
  type ControlIdentity,
  type ControlProfile,
  type ControlTarget,
  type DirectStatus,
} from '../../robot-workflows/src/direct-program.ts'
import type { VisionSelection } from './vla-library-panel.tsx'

type Props = {
  visible: boolean
  target?: ControlTarget
  policy?: ControlIdentity
  vision?: VisionSelection
  command: PolicyPanelPorts['command']
  read: (target: ControlTarget) => Promise<{ control: DirectStatus | null }>
  writable: boolean
  open: (page: 'policy' | 'vla') => void
  tr: Translate
}
const active = (s?: DirectStatus) => s?.phase === 'running' || s?.phase === 'stopping'
const describe = (err: unknown) => (err instanceof Error ? err.message : String(err))

function errorLabel(text: string, tr: Translate) {
  if (text.includes('DIRECT_REPEATED_DELTA'))
    return tr(
      '模型连续给出了相同的相对位移，已拦截第二次动作。请改用绝对目标。',
      'Blocked a repeated relative move. Use an absolute target.',
    )
  if (text.includes('DIRECT_TASK_TIMEOUT'))
    return tr('任务到达时限，未达到官方成功条件。', 'The episode timed out without meeting the task criterion.')
  if (text.includes('DIRECT_MODEL_REQUIRED'))
    return tr('请先选择会话模型，或使用内置指令。', 'Select a session model or use built-in instructions.')
  if (text.includes('DIRECT_FOCUS_UNRECOGNIZED'))
    return tr(
      '未识别指令。试试“第一关节转到 15 度”或切换会话模型。',
      'Unknown instruction. Try “j1 to 15 deg” or use a session model.',
    )
  if (text.includes('DIRECT_OUT_OF_RANGE'))
    return tr('目标超出关节范围，请减小幅度。', 'The target exceeds a joint limit. Reduce the movement.')
  if (text.includes('DIRECT_SOURCE_MISMATCH'))
    return tr('所选模型与当前实例不匹配，返回来源页检查。', 'Check the selected model against the current instance.')
  if (text.includes('DIRECT_CONTROL_STALE') || text.includes('DIRECT_WORLD_MISMATCH'))
    return tr('世界或实例已变化，请重新加载。', 'World or instance changed. Reload the controller.')
  if (text.includes('DIRECT_CONTROL_BUSY'))
    return tr('当前实例已有控制任务，请先停止。', 'Stop the active controller on this instance first.')
  if (text.includes('DIRECT_OFFICIAL_VLA_REQUIRED'))
    return tr('该世界只接受官方控制动作，请先连接匹配的 VLA。', 'This world requires a matched VLA adapter.')
  if (text.includes('DIRECT_POLICY_NOT_BOUND'))
    return tr('请先在 Policy 页准备并应用与当前机器人匹配的策略。', 'Apply a matching policy on the Policy page first.')
  if (text.includes('DIRECT_VLA_NOT_BOUND'))
    return tr('请先在 VLA 页检查并接入兼容的动作模型。', 'Connect a compatible model on the VLA page first.')
  if (text.includes('DIRECT_DECISION_LIMIT'))
    return tr(
      '已用完本轮模型决策次数。请检查当前姿态再继续。',
      'Decision limit reached. Check the pose before continuing.',
    )
  return text
}

export function DirectControlPanel({ visible, target, policy, vision, command, read, writable, open, tr }: Props) {
  const [s, setStatus] = useState<DirectStatus>()
  const [focus, setFocus] = useState('')
  const [program, setProgram] = useState('')
  const [model, setModel] = useState(false)
  const [usePolicy, setUsePolicy] = useState(Boolean(policy))
  const [useVision, setUseVision] = useState(Boolean(vision))
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const request = useRef(0)
  const [refresh, setRefresh] = useState(0)
  const readRef = useRef(read)
  readRef.current = read
  const running = active(s)
  const binding = JSON.stringify(target)
  const [checked, setChecked] = useState(false)
  const visionMode = useVision && vision && 'camera' in vision
  const profile: ControlProfile = {
    planner: model || visionMode ? 'session' : 'local',
    ...(program.trim() ? { program: program.trim() } : {}),
    ...(usePolicy && policy ? { policy } : {}),
    ...(useVision && vision
      ? 'camera' in vision
        ? { vision: { camera: vision.camera } }
        : { vla: vision.identity }
      : {}),
  }
  const dirty = Boolean(s && JSON.stringify(s.profile) !== JSON.stringify(profile))
  useEffect(() => {
    setUseVision(Boolean(vision))
  }, [vision])
  useEffect(() => {
    setUsePolicy(Boolean(policy))
  }, [policy])
  useEffect(() => {
    setStatus(undefined)
    setChecked(false)
    setBusy('')
    setError('')
    return () => {
      request.current++
    }
  }, [binding])
  useEffect(() => {
    if (!visible || !target || busy) return
    let current = true,
      timer: ReturnType<typeof setTimeout> | undefined
    const n = request.current
    const poll = async () => {
      try {
        const { control } = await readRef.current(target)
        if (!current || n !== request.current) return
        setStatus(control ?? undefined)
        if (!checked && control) {
          setProgram(control.profile.program ?? '')
          setModel(control.profile.planner === 'session' && !control.profile.vision)
        }
        setChecked(true)
        if (control && active(control)) timer = setTimeout(poll, 220)
      } catch (e) {
        if (current && n === request.current) {
          setError(describe(e))
          setChecked(true)
        }
      }
    }
    void poll()
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [visible, binding, busy, refresh, checked])
  const execute = async (action: 'load' | 'start' | 'steer' | 'stop' | 'unload') => {
    if (!target || (!writable && action !== 'stop')) return
    const n = ++request.current
    setBusy(action)
    setError('')
    try {
      const result = (await command('robot_direct', {
        ...target,
        action,
        ...(action === 'load' ? { profile } : { controlId: s?.controlId }),
        ...(action === 'start' || action === 'steer' ? { focus: focus.trim() } : {}),
      })) as DirectStatus | null
      if (n !== request.current) return
      setStatus(result ?? undefined)
      if (action === 'steer' || action === 'start') setFocus('')
    } catch (e) {
      if (n === request.current) {
        const detail = describe(e)
        setError(
          action === 'load' && profile.program && detail.includes('P422')
            ? tr(
                '控制程序未通过检查。请核对函数名、关节名、参数和重复次数。',
                'Check the program syntax, joint names, parameters and repeat count.',
              )
            : detail,
        )
      }
    } finally {
      if (n === request.current) {
        setBusy('')
        setRefresh((v) => v + 1)
      }
    }
  }
  const issue = () => void execute(stopIntent(focus) ? 'stop' : running ? 'steer' : 'start')
  const message = error || s?.lastError
  const phase =
    s &&
    {
      loaded: tr('已加载', 'Loaded'),
      running: tr('运行中', 'Running'),
      stopping: tr('停止中', 'Stopping'),
      completed: tr('程序结束', 'Program ended'),
      stopped: tr('已停止', 'Stopped'),
      failed: tr('失败', 'Failed'),
    }[s.phase]
  const stepLabel: Record<string, string> = {
    decide: tr('观察与决策', 'Deciding'),
    move: tr('关节运动', 'Joint motion'),
    shift: tr('相对运动', 'Relative motion'),
    pose: tr('目标姿态', 'Pose'),
    home: tr('回到起点', 'Return'),
    grip: tr('夹爪', 'Gripper'),
    wait: tr('等待', 'Wait'),
    check: tr('检查', 'Check'),
    tcp: 'TCP',
    policy: 'Policy',
    vla: 'VLA',
  }
  const stopLabel: Record<string, string> = {
    USER_STOP: tr('已按指令停止', 'Stopped by user'),
    EXTERNAL_SIM_STOP: tr('仿真已撤销控制', 'Stopped by simulation'),
    JOB_CANCELLED: tr('后台任务已取消', 'Job cancelled'),
    DIRECT_TIME_LIMIT: tr('本轮时间已到', 'Time limit reached'),
    INVALID_OVERRIDE: tr('新指令未识别，已停止旧动作', 'Unrecognized instruction. Previous motion stopped.'),
  }
  const sendDisabled =
    !s ||
    !writable ||
    !!busy ||
    s.phase === 'stopping' ||
    (!running && dirty) ||
    (!focus.trim() && (running || !program.trim()))
  const addExample = () => {
    const j = s?.joints.find((item) => item.unit === 'rad' && item.range)
    const name = JSON.stringify(j?.name ?? 'j1')
    setProgram('shift(' + name + ', 0.12)\nwait(0.25)\nhome()')
  }
  return (
    <div className="lya-control-form" data-testid="robot-direct-panel">
      <div className="lya-row lya-direct-status" role="status" data-testid="direct-status">
        <span className={running ? 'lya-badge lya-badge-accent' : 'lya-badge'}>
          {phase ?? tr('未加载', 'Not loaded')}
        </span>
        {s && (
          <span>
            {s.current ? (stepLabel[s.current] ?? s.current) : tr('待命', 'Idle')} · {tr('动作', 'Step')} {s.step}/
            {DIRECT_MAX_STEPS}
          </span>
        )}
      </div>
      {!target && (
        <p className="lya-help">
          {tr('先启动物理世界，确保当前实例已同步。', 'Start physics and synchronize this instance first.')}
        </p>
      )}
      {s && (
        <>
          <label>
            {tr('人类重点指令', 'Human instruction')}
            <input
              type="text"
              value={focus}
              data-testid="direct-focus"
              maxLength={1024}
              disabled={!writable || s.phase === 'stopping'}
              onChange={(e) => setFocus(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && !sendDisabled) {
                  e.preventDefault()
                  issue()
                }
              }}
              placeholder={tr('如：摆动 2 次、回到起点', 'Try wave 2 or home')}
            />
          </label>
          <div className="lya-row">
            <button
              type="button"
              data-testid="direct-send"
              className="lya-primary"
              disabled={sendDisabled}
              onClick={issue}
            >
              {running
                ? tr('改变目标', 'Redirect')
                : focus.trim()
                  ? tr('执行指令', 'Run instruction')
                  : tr('运行程序', 'Run program')}
            </button>
            <button
              type="button"
              data-testid="direct-stop"
              className="lya-direct-stop"
              disabled={(!running && busy !== 'start') || s.phase === 'stopping' || busy === 'stop'}
              onClick={() => void execute('stop')}
            >
              {tr('停止控制', 'Stop control')}
            </button>
          </div>
          {!running && !dirty && (
            <div className="lya-row lya-direct-suggestions" aria-label={tr('填入指令', 'Fill instruction')}>
              {s.profile.vla && (
                <button type="button" onClick={() => setFocus('vla(1)')}>
                  {tr('填入 VLA 指令', 'Use VLA')}
                </button>
              )}
              {s.profile.policy && (
                <button type="button" onClick={() => setFocus('policy(1,0.1,0,0)')}>
                  {tr('填入策略指令', 'Use policy')}
                </button>
              )}
              {!s.profile.policy && !s.profile.vla && s.joints.length > 0 && (
                <button type="button" onClick={() => setFocus('home()')}>
                  {tr('填入回到起点', 'Use home()')}
                </button>
              )}
            </div>
          )}
          {s.focus && (
            <div className="lya-direct-focus">
              {tr('当前目标', 'Current goal')} · {s.focus}
            </div>
          )}
          {running && (
            <p className="lya-help">
              {tr(
                '新指令将替换剩余动作。停止控制会保留世界。',
                'A new instruction replaces pending actions. Stopping keeps the world open.',
              )}
            </p>
          )}
        </>
      )}
      {message && (
        <div role="alert" className="lya-error" data-testid="direct-error">
          {errorLabel(message, tr)}
          {errorLabel(message, tr) !== message && (
            <details>
              <summary>{tr('详情', 'Details')}</summary>
              {message}
            </details>
          )}
          <button
            onClick={() => {
              setError('')
              setRefresh((v) => v + 1)
            }}
          >
            {tr('刷新状态', 'Refresh status')}
          </button>
        </div>
      )}
      {s?.sourceResult && (
        <p className="lya-help" data-testid="direct-source-result">
          {tr('实际控制周期', 'Control cycles')} · {s.sourceResult.controls}
          {s.sourceResult.termination === 'check_success' && tr(' · 任务成功（官方判定）', ' · Official success')}
          {s.sourceResult.termination === 'duration-exhausted' && tr(' · 仅本次动作窗口结束', ' · Action window ended')}
        </p>
      )}
      {s?.stopReason && <p className="lya-help">{stopLabel[s.stopReason] ?? s.stopReason}</p>}
      {s && (
        <div className="lya-direct-feedback" data-testid="direct-feedback">
          <div className="lya-direct-kicker">
            {tr('关节实测', 'Measured joints')} · {tr('物理步', 'Step')} {s.feedback.stepIndex}
          </div>
          {!s.joints.length && (
            <span className="lya-help">
              {tr('由已匹配的任务控制器执行，按物理步回读。', 'Task adapter active. Feedback uses physics steps.')}
            </span>
          )}
          {s.joints.map((j, i) => (
            <div key={j.name} className="lya-direct-joint">
              <span title={j.name}>{j.name}</span>
              <span>
                {s.feedback.positions[i]?.toFixed(3)}
                {s.goal?.[i] !== undefined ? ' → ' + s.goal[i]!.toFixed(3) : ''} {j.unit}
              </span>
            </div>
          ))}
          {s.redirectMs != null && (
            <span className="lya-help">
              {tr('改目标至首次提交', 'Redirect to first command')} {s.redirectMs} ms
            </span>
          )}
        </div>
      )}
      {!running && (
        <>
          <section className="lya-direct-group">
            <div className="lya-direct-kicker">S2 · {tr('观察与决策', 'Observe and decide')}</div>
            <label>
              {tr('指令理解', 'Planner')}
              <select
                data-testid="direct-planner"
                disabled={!!busy || Boolean(visionMode)}
                value={profile.planner}
                onChange={(e) => setModel(e.target.value === 'session')}
              >
                <option value="local">{tr('内置指令 · 离线', 'Built-in · offline')}</option>
                <option value="session">{tr('当前会话模型', 'Current session model')}</option>
              </select>
            </label>
            {profile.planner === 'session' ? (
              <p className="lya-help">
                {tr(
                  `内置指令优先。开放任务将发送指令和关节状态${visionMode ? '及相机画面' : ''}，最多 ${DIRECT_MAX_DECISIONS} 次模型调用，可能计费。`,
                  `Built-ins first. Other goals send instructions and joint data${visionMode ? ' and camera frames' : ''} for up to ${DIRECT_MAX_DECISIONS} model calls. Charges may apply.`,
                )}
              </p>
            ) : (
              <p className="lya-help">
                {tr(
                  '支持关节目标、摆动、夹爪和 TCP 位移。每步重新观察，人工指令优先。',
                  'Joint, wave, grip and TCP moves. Reobserve after each step. Human instructions take priority.',
                )}
              </p>
            )}
            {vision ? (
              <label className="lya-direct-link">
                <input
                  type="checkbox"
                  data-testid="direct-link-vla"
                  checked={useVision}
                  onChange={(e) => setUseVision(e.target.checked)}
                />
                VLA · {vision.label}
              </label>
            ) : (
              <button type="button" data-testid="direct-open-vla" onClick={() => open('vla')}>
                {tr('连接 VLA', 'Connect VLA')}
              </button>
            )}
            {policy ? (
              <label className="lya-direct-link">
                <input
                  type="checkbox"
                  data-testid="direct-link-policy"
                  checked={usePolicy}
                  onChange={(e) => setUsePolicy(e.target.checked)}
                />
                Policy · {policy.modelId}
              </label>
            ) : (
              <button type="button" data-testid="direct-open-policy" onClick={() => open('policy')}>
                {tr('连接 Policy', 'Connect Policy')}
              </button>
            )}
          </section>
          <section className="lya-direct-group">
            <div className="lya-direct-kicker">S0 · Code as Policy</div>
            <textarea
              rows={3}
              spellCheck={false}
              data-testid="direct-script"
              value={program}
              maxLength={4096}
              onChange={(e) => setProgram(e.target.value)}
              aria-label={tr('控制程序', 'Control program')}
              placeholder={tr('可选。留空即可只用指令控制。', 'Optional. Leave empty to use instructions.')}
            />
            <div className="lya-row">
              <button type="button" disabled={!!program.trim()} onClick={addExample}>
                {tr('填入示例', 'Example')}
              </button>
              <label className="lya-direct-file">
                {tr('导入程序', 'Import code')}
                <input
                  type="file"
                  accept=".cap,.txt"
                  data-testid="direct-import"
                  onChange={async (e) => {
                    const file = e.target.files?.[0]
                    e.target.value = ''
                    if (!file) return
                    if (file.size > 16384) {
                      setError('DIRECT_PROGRAM_SIZE')
                      return
                    }
                    try {
                      const code = await file.text()
                      if (code.length > 4096) throw Error('DIRECT_PROGRAM_SIZE')
                      setProgram(code)
                    } catch (err) {
                      setError(describe(err))
                    }
                  }}
                />
              </label>
            </div>
            <details className="lya-advanced">
              <summary>{tr('指令与程序语法', 'Commands and syntax')}</summary>
              <p className="lya-help">
                {tr(
                  '示例指令包括“第一关节转到 15 度”“末端向上 2 厘米”“回到起点”。使用实际关节名，程序单位为弧度、米、秒，每行一条。',
                  'Try “j1 to 15 deg”, “wave 2” or “home”. Use actual joint names and radians, meters and seconds. One call per line.',
                )}
              </p>
              <code>
                move("j1",0.2) · shift("j1",-0.1) · pose([…]) · home() · grip(0.03) · tcp(0,0,0.02) · wait(0.2) ·
                check("j1",0.2,0.02) · repeat(2) … end
              </code>
              <p className="lya-help">
                {tr(
                  '已匹配后可调用 policy(1,0.2,0,0) 或 vla(1)。不同来源串行交接。',
                  'Matched controllers can run policy(1,0.2,0,0) or vla(1). Sources run one at a time.',
                )}
              </p>
            </details>
          </section>
          <div className="lya-row">
            <button
              className="lya-primary"
              disabled={!target || !writable || !!busy || !checked}
              data-testid="direct-load"
              onClick={() => void execute('load')}
            >
              {busy === 'load'
                ? tr('加载中…', 'Loading…')
                : s
                  ? tr('重新加载', 'Reload')
                  : tr('加载直控', 'Load control')}
            </button>
            {s && (
              <button disabled={!!busy || !writable} data-testid="direct-unload" onClick={() => void execute('unload')}>
                {tr('卸载', 'Unload')}
              </button>
            )}
          </div>
          <p className="lya-help">
            {dirty
              ? tr('设置已改动，请重新加载后再运行。', 'Reload changed settings before running.')
              : tr(
                  `加载不会运动。每次运行最多 ${DIRECT_MAX_SECONDS} 秒、${DIRECT_MAX_STEPS} 个动作。`,
                  `Loading never moves the robot. Each run allows up to ${DIRECT_MAX_SECONDS} s and ${DIRECT_MAX_STEPS} actions.`,
                )}
          </p>
        </>
      )}
      {s && (
        <details className="lya-advanced">
          <summary>{tr('反馈与执行记录', 'Feedback and history')}</summary>
          <p className="lya-help">
            {s.owner} · {s.route ?? 'local'} · S2 {s.decisions}/{DIRECT_MAX_DECISIONS}
          </p>
          {s.history.map((text, i) => (
            <div key={i}>{text}</div>
          ))}
          <code>{s.lastProgram}</code>
          <p>{s.lastPolicyRun}</p>
          <p className="lya-help">
            {tr(
              '程序结束只表示控制步骤完成。抓取等任务需单独核实物理结果。',
              'Program completion confirms control steps only. Verify physical outcomes separately.',
            )}
          </p>
        </details>
      )}
    </div>
  )
}
