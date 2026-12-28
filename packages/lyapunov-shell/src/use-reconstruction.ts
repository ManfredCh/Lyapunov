import { useLayoutEffect, useMemo, useRef, useReducer, useCallback } from 'react'
import type { ReconstructionOptions, ReconstructionState } from './reconstruction-panel.tsx'

type Params = {
  api: { request<T>(path: string, init?: RequestInit): Promise<T> }
  sessionId?: string
  readOnly: boolean
  tr: (zh: string, en: string) => string
  onImported: (value: any) => Promise<void>
}
type Receipt = Omit<ReconstructionState, 'files'> & { runId?: string; asset?: unknown; provider?: unknown }
const provider = 'brush'
const chunkSize = 4 * 1024 * 1024
const photo = (file: File) => /\.(jpe?g|png|webp)$/i.test(file.name)
const movie = (file: File) => /\.(mp4|mov|mkv|webm)$/i.test(file.name)
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const active = (phase: ReconstructionState['phase']) => ['installing', 'uploading', 'running', 'importing'].includes(phase)

// 每个 Workbench 会话只保留一个请求上下文。网络回执和本地编辑同步互斥，
// 同一事件循环内再次点击不能发起第二次安装、训练或导入。
function sessionDraft(sessionId: string | undefined, latest: () => Params) {
  const tr: Params['tr'] = (zh, en) => latest().tr(zh, en)
  let state: ReconstructionState = { engine: '', installed: false, files: [], phase: 'idle' }
  let notify: (() => void) | undefined
  let epoch = 0
  let runId: string | undefined
  let edited = false
  let expectedRun: string | undefined
  let checked = false
  let pollErrors = 0
  let reading = false
  let stopping = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let chunk: AbortController | undefined
  const writable = () => !!sessionId && !latest().readOnly && !!notify
  const idle = () => writable() && !active(state.phase) && !stopping
  const update = (next: ReconstructionState) => {
    state = next
    notify?.()
  }
  const fail = (error: unknown) => {
    stopping = false
    update({ ...state, phase: 'failed', progress: undefined, detail: undefined, error: message(error) })
  }
  const post = (body: object) => latest().api.request<Receipt>('reconstruction', { method: 'POST', body: JSON.stringify(body) })

  function receive(receipt: Receipt) {
    const { runId: id, asset: _, provider: received, ...remote } = receipt
    clearTimeout(timer)
    if (received !== undefined && received !== provider) {
      runId = expectedRun = undefined
      stopping = false
      checked = false
      update({ files: state.files, engine: '', installed: false, phase: 'failed',
        error: tr('返回的重建引擎不受支持，请刷新状态。','Unsupported reconstruction engine. Refresh the status.') })
      return
    }
    checked = true
    pollErrors = 0
    stopping = false
    runId = id
    if (active(remote.phase) && !id) return fail(tr('缺少重建任务编号。','Missing reconstruction run ID.'))
    // 草稿修改后，刷新依赖状态也不能把上一次产物重新绑定到新素材。
    if ((edited || (expectedRun && id !== expectedRun)) && !active(remote.phase) && (remote.result || ['done','imported'].includes(remote.phase))) {
      runId = undefined
      update({ installed: remote.installed, engine: remote.engine, phase: 'idle', files: state.files })
    } else {
      update({ ...remote, files: state.files, result: id && !edited && !active(remote.phase) ? remote.result : undefined })
    }
    if (active(state.phase)) timer = setTimeout(() => void read(true), 1200)
  }

  async function read(poll = false) {
    if (!sessionId || !notify || reading || stopping || (!poll && active(state.phase))) return
    const token = epoch
    reading = true
    if (!poll) update({ ...state, phase: 'checking' })
    try {
      const receipt = await latest().api.request<Receipt>('reconstruction', { method: 'GET' })
      if (token === epoch) receive(receipt)
    } catch (error) {
      if (token !== epoch) return
      if (poll && ++pollErrors <= 2) {
        update({ ...state, error: tr('暂时无法读取进度，正在重试。','Status unavailable. Retrying.') + ' ' + message(error) })
        timer = setTimeout(() => void read(true), 2000 * pollErrors)
      } else {
        fail(error)
      }
    } finally {
      if (token === epoch) reading = false
    }
  }

  function edit(files: File[]) {
    if (!idle()) return
    if (files.length > 4096 || files.reduce((n, file) => n + file.size, 0) > 4 * 1024 ** 3)
      return fail(tr('每个项目最多 4096 个文件，总大小不能超过 4 GiB。','Each project is limited to 4096 files and 4 GiB.'))
    if (files.some(file => !file.size) || !(files.every(photo) || (files.length === 1 && movie(files[0]))))
      return fail(tr('请选择非空照片或单个视频，不能混合输入。','Select non-empty photos or a single video.'))
    edited = true
    runId = undefined
    update({ engine: state.engine, installed: state.installed, phase: reading ? 'checking' : 'idle', files })
    if (!checked) void read()
  }

  async function cancel() {
    if (!writable() || stopping || !['installing','uploading','running'].includes(state.phase)) return
    stopping = true
    update({ ...state, detail: tr('正在请求取消…','Requesting cancellation…') })
    if (!runId) return // 等待创建请求返回任务身份，随后立即取消。
    const token = ++epoch
    reading = false
    clearTimeout(timer)
    chunk?.abort()
    chunk = undefined
    try {
      const receipt = await post({ action: 'cancel', runId })
      if (token === epoch) receive(receipt)
    } catch (error) {
      if (token === epoch) fail(error)
    }
  }

  async function start(options?: ReconstructionOptions) {
    if (!idle() || reading || !!options !== state.installed) return
    const { files, engine, installed } = state
    if (options && !(files.length >= 8 || (files.length === 1 && movie(files[0]))))
      return fail(tr('需要至少 8 张照片或一个视频。','Select at least 8 photos or a video.'))
    const token = ++epoch
    runId = undefined
    const api = latest().api
    update({ engine, installed, files, phase: options ? 'uploading' : 'installing' })
    let uploadId: string | undefined
    try {
      const created = await post(options
        ? { action: 'upload', provider, files: files.map(({ name, size }) => ({ name, size })) }
        : { action: 'install', provider })
      if (token !== epoch) {
        if (options && created.runId && created.phase === 'uploading')
          await api.request('reconstruction', { method: 'POST', body: JSON.stringify({ action: 'cancel', runId: created.runId }) })
        return
      }
      runId = created.runId
      if (created.provider !== undefined && created.provider !== provider) return receive(created)
      if (created.phase === 'failed' || created.phase === 'cancelled') return receive(created)
      if (!runId && (options || active(created.phase))) throw new Error(tr('缺少重建任务编号。','Missing reconstruction run ID.'))
      if (stopping && (options || active(created.phase))) {
        stopping = false
        return cancel()
      }
      if (!options || !runId) return receive(created)
      if (created.phase !== 'uploading') return receive(created)
      uploadId = runId
      const total = files.reduce((n, file) => n + file.size, 0)
      let sent = 0
      chunk = new AbortController()
      for (const [index, file] of files.entries()) {
        for (let offset = 0; offset < file.size; offset += chunkSize) {
          if (!writable()) throw new Error(tr('工作区已切换为只读。','Workspace switched to read-only.'))
          const query = new URLSearchParams({ runId: uploadId, index: String(index), offset: String(offset) })
          const body = file.slice(offset, offset + chunkSize)
          const ack = await api.request<{ offset: number }>('reconstruction-chunk?' + query, {
            method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body, signal: chunk.signal,
          })
          if (token !== epoch) return
          if (ack.offset !== offset + body.size) throw new Error(tr('分片写入长度不符','Chunk offset mismatch') + ' · ' + file.name)
          sent += body.size
          update({ ...state, progress: sent / total, detail: (index + 1) + '/' + files.length + ' · ' + file.name })
        }
      }
      if (!writable()) throw new Error(tr('工作区已切换为只读。','Workspace switched to read-only.'))
      chunk = undefined
      expectedRun = runId
      edited = false
      const receipt = await post({ action: 'start', runId, options })
      uploadId = undefined
      if (token === epoch) receive(receipt)
    } catch (error) {
      if (token !== epoch) return
      if (uploadId) {
        stopping = true
        try { await post({ action: 'cancel', runId: uploadId }) }
        catch (cleanup) { if (token === epoch) fail(message(error) + ' · ' + message(cleanup)); return }
      }
      if (token === epoch) fail(error)
    } finally {
      if (token === epoch) chunk = undefined
    }
  }

  async function importResult() {
    if (!idle() || reading || edited || !runId || !state.result || state.phase === 'imported') return
    const token = ++epoch
    update({ ...state, phase: 'importing', error: undefined })
    try {
      const receipt = await post({ action: 'import', runId })
      if (token !== epoch) return
      if (receipt.phase === 'failed' || (receipt.provider !== undefined && receipt.provider !== provider)) return receive(receipt)
      if (receipt.runId !== runId || !receipt.asset) throw new Error(tr('导入回执缺少对应资产。','Missing matching asset in import receipt.'))
      await latest().onImported(receipt.asset)
      if (token === epoch) receive(receipt)
    } catch (error) {
      if (token === epoch) fail(error)
    }
  }

  return {
    snapshot: () => state,
    subscribe(callback: () => void) {
      notify = callback
      if (state.phase === 'checking' && !reading) void read()
      const api = latest().api
      return () => {
        notify = undefined
        epoch++
        reading = false
        clearTimeout(timer)
        chunk?.abort()
        if (chunk && runId && !stopping)
          void api.request('reconstruction', { method: 'POST', body: JSON.stringify({ action: 'cancel', runId }) }).catch(() => {})
      }
    },
    refresh: () => read(),
    addFiles: (batch: File[]) => { if (batch.length) edit([...state.files, ...batch]) },
    onRemove: (index: number) => edit(state.files.filter((_, i) => i !== index)),
    onClear: () => edit([]),
    onInstall: () => start(),
    onRun: (options: ReconstructionOptions) => start(options),
    onCancel: cancel,
    onImport: importResult,
  }
}

export function useReconstruction(params: Params) {
  const latest = useRef(params)
  useLayoutEffect(() => { latest.current = params })
  const { sessionId, tr, readOnly } = params
  const draft = useMemo(() => sessionDraft(sessionId, () => latest.current), [sessionId])
  // 聊天拖放的待处理文件在布局阶段送达，订阅必须先于入口生效。
  const [, repaint] = useReducer((n: number) => n + 1, 0)
  const pending = useRef(false)
  const refresh = useCallback(() => {
    if (!sessionId) { pending.current = true; return }
    return draft.refresh()
  }, [draft, sessionId])
  useLayoutEffect(() => {
    const unsubscribe = draft.subscribe(repaint)
    if (sessionId && pending.current) {
      pending.current = false
      void draft.refresh()
    }
    return unsubscribe
  }, [draft, sessionId])
  const state = draft.snapshot()
  const { addFiles, onRemove, onClear, onInstall, onRun, onCancel, onImport } = draft
  return { props: {
    state, tr, readOnly: !sessionId || readOnly, onFiles: addFiles, onRefresh: refresh,
    onRemove, onClear, onInstall, onRun, onCancel, onImport,
  }, addFiles, refresh }
}
