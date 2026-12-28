import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { CanvasTranslate } from '../../robot-workflows/src/control-canvas.ts'
import type { DirectEvent, DirectStatus } from '../../robot-workflows/src/direct-program.ts'

export type MissionDraft = {
  goal: string
  source: 'canvas' | 'session'
  auto: boolean
  useCamera?: boolean
  rounds: string
  seconds: string
}

export function initialMission(): MissionDraft {
  return { goal: '', source: 'canvas', auto: false, rounds: '12', seconds: '90' }
}

export function missionBudget(draft: MissionDraft) {
  if (!draft.auto) return
  const rounds = Number(draft.rounds)
  const seconds = Number(draft.seconds)
  if (draft.source !== 'session' || !Number.isInteger(rounds) || rounds < 1 || rounds > 256 ||
      !Number.isInteger(seconds) || seconds < 1 || seconds > 1800)
    throw Error('DIRECT_MISSION_BUDGET_INVALID')
  return { maxRounds: rounds, maxSeconds: seconds }
}

// 只保留当前控制器已经返回的公开事件。状态轮询可含重复或截短的窗口。
export type EventFeed = { controlId: string; items: DirectEvent[]; goals: Record<number, string> }
export function appendEvents(previous: EventFeed | undefined, current?: DirectStatus): EventFeed | undefined {
  if (!current) return
  const feed = previous?.controlId === current.controlId ? previous : { controlId: current.controlId, items: [], goals: {} }
  if (!current.events?.length) return feed
  const last = feed.items.at(-1)?.seq ?? -1
  let cursor = last
  const newer = current.events.filter(e => {
    if (e.seq <= cursor) return false
    cursor = e.seq
    return true
  })
  if (!newer.length) return feed
  const items = [...feed.items, ...newer].slice(-1024)
  // 原始目标只出现在本次会话的对话中，不向事件记录写入用户文本。
  const goals: Record<number, string> = { ...feed.goals }
  if (current.owner === 'human' && current.focus &&
      newer.some(e => e.kind === 'goal' && e.layer === 'human' && e.intent === current.intent)) {
    goals[current.intent] = current.focus
  }
  const retained = new Set(items.filter(e => e.kind === 'goal').map(e => e.intent))
  for (const id of Object.keys(goals)) if (!retained.has(+id)) delete goals[+id]
  return { controlId: current.controlId, items, goals }
}

function label(event: DirectEvent, tr: CanvasTranslate) {
  return {
    goal: tr('目标', 'Goal'), observe: tr('观测', 'Observation'), plan: tr('决策摘要', 'Plan'),
    act: tr('动作', 'Action'), feedback: tr('回执', 'Feedback'), stop: tr('停止', 'Stop'),
    error: tr('失败', 'Error'),
  }[event.kind]
}

function clock(at: number) {
  const d = new Date(at)
  if (!Number.isFinite(d.getTime())) return ''
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':')
}

function Stream({ items, conversation, tr, extra, view }: {
  view: 'dialog' | 'events'
  items: DirectEvent[]
  conversation?: boolean
  tr: CanvasTranslate
  extra?: ReactNode
}) {
  const list = useRef<HTMLDivElement>(null)
  const [follow, setFollow] = useState(true)
  const last = items.at(-1)?.seq
  useLayoutEffect(() => {
    if (list.current && follow) list.current.scrollTop = list.current.scrollHeight
  }, [last, follow, view])
  const name = conversation ? tr('任务对话', 'Conversation') : tr('执行记录', 'Execution log')
  return <section className="cm-stream">
    <div className="cm-heading">
      <strong>{name}</strong>{extra}
      {!follow && <button type="button" onClick={() => setFollow(true)}>{tr('回到最新', 'Latest')} ↓</button>}
    </div>
    <div ref={list} className="cm-scroll" tabIndex={0} role="log" aria-label={name} aria-live={conversation ? 'polite' : 'off'}
      data-testid={conversation ? 'mission-dialog' : 'mission-events'} onScroll={e => {
        const el = e.currentTarget
        setFollow(el.scrollHeight - el.clientHeight - el.scrollTop < 30)
      }}>
      {!conversation && items[0] && items[0].seq > 1 && <small>{tr('较早记录已省略。','Earlier entries omitted.')}</small>}
      {!items.length && <p className="cm-empty">{conversation
        ? tr('输入主目标。运行后，可随时改令或停止。', 'Enter the main goal. Redirect or stop while running.')
        : tr('等待当前控制器发回观测、动作与回执。', 'Waiting for observations, actions and feedback from the controller.')}</p>}
      {items.map(item => <article key={item.seq} data-layer={item.layer} data-kind={item.kind} data-seq={item.seq}>
        <div className="cm-line"><b>{item.layer === 'human' ? tr('你', 'You') : item.layer}</b>
          <span>{label(item, tr)}</span>
          {item.round > 0 && <span>{tr('第 ', 'Round ')}{item.round}{tr(' 轮', '')}</span>}
          <time>{clock(item.at)}</time>
        </div>
        <div className="cm-text">{item.text}</div>
      </article>)}
    </div>
  </section>
}

type Props = {
  tr: CanvasTranslate
  robot?: string
  onBack(): void
  onCanvas(): void
  onPrepare(): void
  onCheck(): void
  onStop(): void
  onSubmit(): void
  state?: DirectStatus
  feed?: EventFeed
  draft: MissionDraft
  edit(delta: Partial<MissionDraft>): void
  focus: string
  onFocus(value: string): void
  locked: boolean
  disabled: boolean
  requiresWorld: boolean
  readOnly: boolean
  busy: string
  status: string
  problem?: string
  lanes: ReactNode
  session: boolean
  s1?: string
  camera?: string
  stopIntent: boolean
}

export function ControlMission(p: Props) {
  const { tr, state, draft, busy } = p
  const [view, setView] = useState<'dialog' | 'events'>('dialog')
  const active = state?.phase === 'running' || state?.phase === 'stopping'
  const events = p.feed?.controlId === state?.controlId ? p.feed?.items ?? [] : []
  const chat = events.filter(e => e.layer === 'human' || e.kind === 'goal' || e.kind === 'error' ||
    e.kind === 'stop' || (e.layer === 'S2' && e.kind === 'plan')).map(e =>
      e.layer === 'human' && e.kind === 'goal' && p.feed?.goals[e.intent]
        ? { ...e, text: p.feed.goals[e.intent]! } : e)
  const goal = active ? p.focus : draft.goal
  const budget = active ? state?.profile.mission : undefined
  const auto = active ? Boolean(budget) : draft.auto
  const session = active ? state!.profile.planner === 'session' : draft.source === 'session' || p.session
  const invalid = !active && auto && (!Number.isInteger(+draft.rounds) || +draft.rounds < 1 || +draft.rounds > 256 ||
    !Number.isInteger(+draft.seconds) || +draft.seconds < 1 || +draft.seconds > 1800)
  const submitDisabled = active ? !!busy || state?.phase !== 'running' || !goal.trim() || (p.readOnly && !p.stopIntent)
    : p.disabled || invalid || !goal.trim() || p.stopIntent
  const submit = () => { if (!submitDisabled) p.onSubmit() }
  const canStop = active && busy !== 'stop' && state?.phase !== 'stopping' || busy === 'mission'
  const latest = events.at(-1)
  const round = latest?.intent === state?.intent ? latest?.round ?? 0 : 0
  const progress = active && round > 0 && budget ? tr(' · 第 ', ' · Round ') + round + '/' + budget.maxRounds + tr(' 轮', '') : ''
  const locked = p.locked || !!busy
  return <aside className="cm-view" data-testid="mission-panel" aria-label={tr('机器人任务对话', 'Robot mission')}>
    <header className="cm-top">
      <button type="button" data-testid="mission-close" disabled={!!busy} onClick={p.onBack}>{tr('‹ 场景', '‹ Scene')}</button>
      <strong>{tr('任务对话', 'Mission')}</strong>
      <span title={p.robot}>{p.robot || tr('未绑定机器人', 'No robot')}</span>{p.lanes}
      <button type="button" disabled={!!busy} data-testid="mission-canvas" onClick={p.onCanvas}>{tr('控制画布', 'Canvas')} →</button>
    </header>
    <div className="cm-config">
      <label>S2 <select data-testid="mission-source" disabled={locked}
        value={active ? session ? 'session' : 'canvas' : draft.source}
        onChange={e => p.edit({ source: e.target.value === 'session' ? 'session' : 'canvas', auto: false, useCamera: false })}>
        <option value="canvas">{tr('沿用画布', 'From canvas')}</option>
        <option value="session">{tr('会话模型', 'Session model')}</option>
      </select></label>
      <label title={tr('选择会话模型后，可启用受轮次与时间限制的自主执行。', 'Select the session model for bounded autonomous execution.')}>
        <input data-testid="mission-auto" type="checkbox" checked={auto} disabled={locked || draft.source !== 'session'}
          onChange={e => p.edit({ auto: e.target.checked })} />
        {tr('自动循环', 'Auto loop')}
      </label>
      {draft.source === 'session' && !p.camera && <label>
        <input type="checkbox" data-testid="mission-camera" checked={!!draft.useCamera}
          disabled={locked} onChange={e => p.edit({ useCamera: e.target.checked })}/>
        {tr('发送机身画面', 'Share body camera')}
      </label>}
      {auto && <>
        <label>{tr('最多轮数', 'Rounds')} <input data-testid="mission-rounds" type="number" min={1} max={256}
          disabled={locked} value={budget?.maxRounds ?? draft.rounds} onChange={e => p.edit({ rounds: e.target.value })}/></label>
        <label>{tr('时限（秒）', 'Time (s)')} <input data-testid="mission-seconds" type="number" min={1} max={1800}
          disabled={locked} value={budget?.maxSeconds ?? draft.seconds} onChange={e => p.edit({ seconds: e.target.value })}/></label>
      </>}
      <div className="cm-hint">
        {!active && draft.source !== 'session' && tr('选择会话模型可开启自动循环。', 'Select Session model for auto loop. ')}
        {session && tr('调用模型会发送指令和状态，可能计费。', 'Model calls send goals and state and may incur charges. ')}
        {draft.useCamera && !p.camera && tr('每次决策将机身相机画面发送到所选会话模型。', 'Each decision shares a body camera frame with the selected session model. ')}
        {p.camera && tr('会话模型接收相机画面 · ', 'Session model receives frames from ') + p.camera + tr('。', '. ')}
        {p.s1 && tr('S1 画面与目标将发送至本机视觉服务 · ', 'S1 frames and target go to the local vision service · ') + p.s1 + tr('。', '. ')}
        {auto && tr('轮次或实际时间先到即止。', 'Stops at the round or wall-clock limit.')}
      </div>
    </div>
    <nav className="cm-tabs" aria-label={tr('切换记录', 'Select stream')}>
      <button type="button" data-testid="mission-dialog-tab" aria-pressed={view==='dialog'} onClick={() => setView('dialog')}>{tr('对话','Conversation')}</button>
      <button type="button" data-testid="mission-events-tab" aria-pressed={view==='events'} onClick={() => setView('events')}>
        {tr('执行记录', 'Execution')} · {events.length}
      </button>
    </nav>
    <div className="cm-columns" data-view={view}>
      <Stream view={view} key={'chat-'+state?.controlId} tr={tr} items={chat} conversation/>
      <Stream view={view} key={'log-'+state?.controlId} tr={tr} items={events}
        extra={round>0&&<small>{tr('第 ', 'Round ')}{round}{tr(' 轮', '')}</small>}/>
    </div>
    <div className="cm-compose">
      <div className="cm-state" data-testid="mission-state" role={p.problem||invalid?'alert':'status'}>
        {p.problem || (invalid && tr('轮数需为 1–256 的整数，时限为 1–1,800 秒的整数。', 'Use 1–256 whole rounds and 1–1,800 whole seconds.')) ||
          (busy && tr('处理中…', 'Working…')) || p.status + progress}
      </div>
      {active && state?.focus && <div className="cm-active">
        <span title={state.focus}>{tr('当前目标 · ', 'Active · ')}{state.focus}</span>
        <button type="button" disabled={!!p.focus || p.readOnly || !!busy || state.phase!=='running'}
          data-testid="mission-edit" onClick={()=>p.onFocus(state.focus)}>{tr('编辑目标', 'Edit goal')}</button>
      </div>}
      <label>{active ? tr('改令', 'Redirect') : tr('主目标', 'Main goal')}
        <textarea data-testid="mission-goal" rows={5} maxLength={4096} value={goal}
          disabled={p.readOnly || !!busy || state?.phase==='stopping'}
          placeholder={active ? tr('输入新动作，换跟随目标需先停止。','Enter a new motion. Stop first to change the tracked object.')
            : tr('例：先站稳 1 秒，再前进 2 秒，最后左转 1 秒。', 'Example: Stand for 1 s, walk forward for 2 s, then turn left for 1 s.')}
          onChange={e => active ? p.onFocus(e.target.value) : p.edit({ goal: e.target.value })}
          onKeyDown={e => {
            if (e.key==='Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing && !e.repeat) {
              e.preventDefault()
              submit()
            }
          }}/>
      </label>
      <div className="cm-actions">
        <small>Ctrl / ⌘ + Enter</small>
        {p.requiresWorld && !active
          ? <button type="button" className="cm-primary" data-testid="mission-prepare" disabled={p.disabled} onClick={p.onPrepare}>{tr('准备 G1 · 重建世界','Prepare G1 · rebuild world')}</button>
          : <>
            {!active && <button type="button" data-testid="mission-check" disabled={p.disabled||invalid} onClick={p.onCheck}>{tr('检查绑定','Check')}</button>}
            <button type="button" className="cm-primary" data-testid="mission-run" disabled={submitDisabled} onClick={submit}>
              {active ? p.stopIntent ? tr('停止','Stop') : tr('发送改令','Redirect') : tr('执行任务','Run mission')}
            </button>
          </>}
        <button type="button" data-testid="mission-stop" disabled={!canStop} onClick={p.onStop}>
          {busy==='mission' ? tr('取消启动','Cancel start') : tr('停止','Stop')}
        </button>
      </div>
    </div>
  </aside>
}
