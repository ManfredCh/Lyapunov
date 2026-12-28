import { useLayoutEffect, useMemo, useRef, useReducer } from 'react'
import {
  SAND_PROMPT_LIMIT, sandDefaults, validateSandSpec,
  type SandFormat, type SandPhase, type SandSpec, type SandView,
} from './sand3d-contract.ts'

type Params = {
  api: {
    request<T>(path: string, init?: RequestInit): Promise<T>
    mediaURL(path: string, query: Record<string, string | undefined>): string
  }
  sessionId?: string
  readOnly: boolean
  tr: (zh: string, en: string) => string
  onImported: (asset: NonNullable<SandView['asset']>) => Promise<void>
}
type State = {
  prompt: string
  spec: SandSpec
  view: SandView
  checking: boolean
  stopping: boolean
  warning?: string
}
type Operation = 'install' | 'draft' | 'generate' | 'import'
const running = (p: SandPhase) => ['installing', 'drafting', 'generating', 'importing'].includes(p)
const reason = (error: unknown) => error instanceof Error ? error.message : String(error)

// 仅在当前工作台保留编辑草稿。任务归宿主所有，关闭面板、刷新和重试均不重发生成请求。
function createDraft(sessionId: string | undefined, latest: () => Params) {
  let state: State = {
    prompt: '', spec: { ...sandDefaults.plate }, checking: false, stopping: false,
    view: { installed: false, phase: 'idle' },
  }
  let notify: (() => void) | undefined
  let epoch = 0
  let edited = false
  let poll: ReturnType<typeof setTimeout> | undefined
  let operation: Operation | undefined
  let cancelSent = false
  const writable = () => !!sessionId && !!notify && !latest().readOnly
  const busy = () => state.checking || state.stopping || running(state.view.phase)
  const update = (patch: Partial<State>) => {
    state = { ...state, ...patch }
    notify?.()
  }
  const tr = (zh: string, en: string) => latest().tr(zh, en)
  const post = (body: object) => latest().api.request<SandView>('sand3d', {
    method: 'POST', body: JSON.stringify(body),
  })
  function subscribe(cb: () => void) {
    notify = cb
    return () => {
      ++epoch
      clearTimeout(poll)
      notify = undefined
    }
  }
  const failure = (error: unknown) => {
    clearTimeout(poll)
    cancelSent = false
    operation = undefined
    // 创建请求失败且没有回执时，无法按编号取消。允许用户刷新查询，不能假装任务仍在提交。
    const view = running(state.view.phase) && !state.view.runId
      ? { ...state.view, phase: 'failed' as const } : state.view
    update({ view, checking: false, stopping: false, warning: reason(error) })
  }

  async function receive(view: SandView, id: number, expected?: string) {
    if (!notify || id !== epoch) return
    if (expected && view.runId !== expected)
      throw Error(tr('任务已切换，请刷新确认。', 'The task changed. Refresh to check its status.'))
    if ((running(view.phase) || view.result) && !view.runId)
      throw Error(tr('缺少任务编号，请刷新。', 'The task ID is missing. Refresh to retry.'))
    const previous = state.view
    const next: SandView = {
      modelReady: previous.modelReady, route: previous.route, ...view,
    }
    // 当前草稿修改后刷新运行时，不用旧任务覆盖它，也不把旧产物误作新参数的结果。
    if (edited && !operation && !running(next.phase)) {
      update({ view: { installed: next.installed, modelReady: next.modelReady, route: next.route, phase: 'idle' },
        checking: false, stopping: false, warning: undefined })
      return
    }
    if (running(next.phase)) {
      update({ view: next, checking: false, warning: undefined })
      if (state.stopping && !cancelSent) {
        await cancelRun(next.runId!)
      } else {
        poll = setTimeout(() => void refresh(true), 1100)
      }
      return
    }
    cancelSent = false
    const completed = operation
    operation = undefined
    let spec = state.spec
    if (next.spec && (next.phase === 'drafted' || next.phase === 'done' || next.phase === 'imported')) {
      spec = validateSandSpec(next.spec)
      edited = false
    }
    if (next.phase === 'drafted' && !next.spec)
      throw Error(tr('模型没有返回可用参数。', 'The model did not return usable parameters.'))
    if (next.phase === 'done' && !next.result)
      throw Error(tr('未收到生成文件，请刷新确认。', 'Missing generated file. Refresh to check.'))
    if (completed === 'import' && next.phase === 'imported' && !next.asset)
      throw Error(tr('缺少导入回执，请检查素材库。', 'Missing import receipt. Check the asset library.'))
    update({ view: next, spec, checking: false, stopping: false, warning: undefined })
    if (completed === 'import' && next.phase === 'imported' && next.asset && writable()) {
      try { await latest().onImported(next.asset) }
      catch (error) {
        if (id === epoch) update({ warning: tr('已导入，素材库刷新失败。', 'Imported, but asset refresh failed. ') + reason(error) })
      }
    }
  }

  async function refresh(polling = false) {
    if (!notify || !sessionId || state.checking || (!polling && state.stopping) || (!polling && running(state.view.phase) && !state.warning)) return
    clearTimeout(poll)
    const id = ++epoch
    const expected = polling ? state.view.runId : undefined
    if (!polling) update({ checking: true, warning: undefined })
    try {
      const view = await latest().api.request<SandView>('sand3d', { method: 'GET' })
      await receive(view, id, expected)
    } catch (error) {
      if (id === epoch) failure(error)
    }
  }

  async function start(action: Operation) {
    if (busy() || !writable() || state.warning) return
    const { prompt, spec, view } = state
    if (action === 'draft' && (view.modelReady === false || !prompt.trim() || prompt.length > SAND_PROMPT_LIMIT)) return
    if (action === 'generate' && !view.installed) return
    if (action === 'install' && view.installed) return
    if (action === 'import' && (!view.runId || view.phase !== 'done' || !view.result)) return
    const id = ++epoch
    const phase: Record<Operation, SandPhase> = {
      install: 'installing', draft: 'drafting', generate: 'generating', import: 'importing',
    }
    const expected = action === 'import' ? view.runId : undefined
    try {
      const input = action === 'draft' ? { prompt: prompt.trim() }
        : action === 'generate' ? { spec: validateSandSpec(spec) }
        : action === 'import' ? { runId: expected } : {}
      operation = action
      update({ warning: undefined, view: {
        phase: phase[action], installed: view.installed, modelReady: view.modelReady, route: view.route, runId: expected,
      } })
      await receive(await post({ action, ...input }), id, expected)
    } catch (error) {
      if (id === epoch) failure(error)
    }
  }

  async function cancelRun(runId: string) {
    const id = ++epoch
    clearTimeout(poll)
    cancelSent = true
    try {
      const view = await post({ action: 'cancel', runId })
      if (!notify || id !== epoch) return
      if (view.runId !== runId) throw Error(tr('请刷新确认任务状态。', 'Refresh to check the task.'))
      // 取消请求可能先于宿主实际退出。此后只轮询，不重复发送取消。
      if (running(view.phase)) {
        update({ view: { ...state.view, ...view }, stopping: true })
        poll = setTimeout(() => void refresh(true), 1100)
      } else {
        await receive(view, id, runId)
      }
    } catch (error) {
      if (id === epoch) failure(error)
    }
  }
  function cancel() {
    if (!writable() || state.checking || state.stopping || !running(state.view.phase) || state.view.phase === 'importing') return
    update({ stopping: true })
    if (state.view.runId) return cancelRun(state.view.runId)
  }

  function edit(spec: SandSpec) {
    if (!writable() || busy()) return
    const { modelReady, route, installed } = state.view
    edited = true
    update({ spec, view: { phase: 'idle', installed, route, modelReady } })
  }
  return {
    subscribe, snapshot: () => state, refresh, start, cancel, edit,
    prompt: (prompt: string) => { if (writable() && !busy()) update({ prompt }) },
  }
}

export function useSand3D(params: Params) {
  const latest = useRef(params)
  useLayoutEffect(() => { latest.current = params })
  const { sessionId, tr, readOnly, api } = params
  const draft = useMemo(() => createDraft(sessionId, () => latest.current), [sessionId])
  const [, repaint] = useReducer((n: number) => n + 1, 0)
  useLayoutEffect(() => draft.subscribe(repaint), [draft])
  const state = draft.snapshot()
  const refresh = useMemo(() => () => draft.refresh(), [draft])
  return { refresh, props: {
    ...state, tr, readOnly: !sessionId || readOnly, active: running(state.view.phase),
    onPrompt: draft.prompt, onEdit: draft.edit, onStart: draft.start, onRefresh: refresh, onCancel: draft.cancel,
    fileURL: (format: SandFormat) => api.mediaURL('sand3d', { runId: state.view.runId, format }),
  } }
}
export type SandPanelProps = ReturnType<typeof useSand3D>['props']
