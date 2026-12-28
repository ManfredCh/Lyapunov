import { expect, test, mock } from 'bun:test'
import { createRequire } from 'node:module'
import type { useReconstruction } from '../src/use-reconstruction.ts'

test('重建工作台仅按需请求，按确认偏移上传，隔离草稿、会话与取消', async () => {
  const req = createRequire(new URL('../../../.upstream/deepseek-harness-0.4.0-rc.1/package.json', import.meta.url))
  const { JSDOM } = req('jsdom')
  const dom = new JSDOM('<main></main>')
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const key of ['window', 'document', 'Node', 'HTMLElement', 'navigator', 'IS_REACT_ACT_ENVIRONMENT']) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : dom.window[key] })
  }
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { useReconstruction: useDraft } = await import('../src/use-reconstruction.ts')
  const root = createRoot(document.querySelector('main')!)
  let hook!: ReturnType<typeof useReconstruction>
  const actions: string[] = []
  const calls: Array<{ path: string; body: Record<string, unknown> }> = []
  let delayed: Promise<unknown> | undefined
  const chunks: number[][] = []
  const base = { engine: 'fixture', installed: true, phase: 'idle' }
  const done = { ...base, phase: 'done', runId: 'test-run', result: { bytes: 32, cameras: 8, points: 20, gaussians: 300 } }
  const upload = { ...base, phase: 'uploading', runId: 'test-run' }
  let remote: typeof base & { provider?: string; runId?: string } = base
  let waitForUpload: Promise<typeof upload> | undefined
  let waitForChunk: Promise<{ offset: number }> | undefined
  let signal: AbortSignal | null | undefined
  let wrongOffset = false
  let rejectStart = false
  async function request(path: string, init?: RequestInit): Promise<unknown> {
    if (path.startsWith('reconstruction-chunk?')) {
      const query = new URLSearchParams(path.split('?')[1])
      const offset = Number(query.get('offset'))
      signal = init?.signal
      const body = init?.body as Blob
      chunks.push([Number(query.get('index')), offset, body.size])
      expect(init?.headers).toEqual({ 'content-type': 'application/octet-stream' })
      return waitForChunk ?? { offset: offset + body.size + Number(wrongOffset) }
    }
    const body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ path, body })
    actions.push(body.action || 'GET')
    switch (body.action) {
      case 'upload': return waitForUpload ?? upload
      case 'start':
        if (rejectStart) throw Error('尚有一个任务在运行')
        return { ...upload, phase: 'running' }
      case 'import': return { ...done, phase: 'imported', asset: { id: 3 } }
      case 'cancel': return { ...upload, phase: 'cancelled' }
      case 'install': return { ...upload, phase: 'installing' }
      default: return delayed ?? remote
    }
  }
  const api = { request: <T,>(path: string, init?: RequestInit) => request(path, init) as Promise<T> }
  const onImported = mock(async (_asset: unknown) => {})
  function Fixture({ sessionId }: { sessionId?: string }) {
    hook = useDraft({ api, sessionId, tr: zh => zh, readOnly: false, onImported })
    return null
  }
  const render = (sessionId?: string) => act(async () => root.render(createElement(Fixture, { sessionId })))
  const options = { maxFrames: 40, maxWidth: 640, fps: 1, steps: 250, mode: 'sequential' as const }
  const movie = new File([new Uint8Array(4 * 1024 * 1024 + 3)], 'input.mp4')
  const photos = Array.from({ length: 8 }, (_, i) => new File(['abc'], i + '.jpg'))
  try {
    await render()
    await act(async () => { hook.refresh() })
    expect(actions).toEqual([])
    await render('one')
    expect(actions).toEqual(['GET'])
    await act(async () => hook.addFiles(Array(4097).fill(photos[0])))
    expect(hook.props.state.files).toHaveLength(0)
    await act(async () => hook.addFiles(Array(1024).fill(movie)))
    expect(hook.props.state.error).toContain('4 GiB')
    await act(async () => hook.addFiles([movie]))
    await act(async () => { await Promise.all([hook.props.onRun(options), hook.props.onRun(options)]) })
    expect(chunks).toEqual([[0,0,4194304],[0,4194304,3]])
    expect(actions).toEqual(['GET','upload','start'])
    expect(calls[0].path).toBe('reconstruction')
    expect(calls[1].body.provider).toBe('brush')
    expect(calls[2].body).toEqual({ action: 'start', runId: 'test-run', options })
    remote = done
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1300)) })
    expect(hook.props.state.result).toEqual(done.result)
    await act(async () => { await Promise.all([hook.props.onImport(), hook.props.onImport()]) })
    expect(onImported).toHaveBeenCalledTimes(1)
    expect(onImported).toHaveBeenCalledWith({ id: 3 })
    await act(async () => { hook.props.onClear(); hook.addFiles(photos); await hook.refresh() })
    expect(hook.props.state.result).toBeUndefined()
    await act(async () => { await hook.props.onImport() })
    expect(onImported).toHaveBeenCalledTimes(1)
    wrongOffset = true
    await act(async () => { await hook.props.onRun(options) })
    expect(actions.slice(-2)).toEqual(['upload','cancel'])
    expect(hook.props.state.error).toContain('分片')
    wrongOffset = false
    rejectStart = true
    await act(async () => { await hook.props.onRun(options) })
    expect(actions.slice(-3)).toEqual(['upload','start','cancel'])
    expect(hook.props.state.error).toContain('尚有一个任务')
    rejectStart = false
    let release!: (value: typeof upload) => void
    waitForUpload = new Promise(resolve => { release = resolve })
    await act(async () => {
      const creating = hook.props.onRun(options)
      await hook.props.onCancel()
      release(upload)
      await creating
    })
    expect(actions.slice(-2)).toEqual(['upload','cancel'])
    expect(hook.props.state.phase).toBe('cancelled')
    waitForUpload = undefined
    let finish!: (value: { offset: number }) => void
    waitForChunk = new Promise(resolve => { finish = resolve })
    await act(async () => { void hook.props.onRun(options) })
    await render('two')
    expect(signal?.aborted).toBe(true)
    await act(async () => finish({ offset: 3 }))
    expect(actions.at(-1)).toBe('cancel')
    expect(hook.props.state.files).toHaveLength(0)
    expect(hook.props.state.phase).toBe('idle')
    await act(async () => { await hook.props.onInstall() })
    expect(hook.props.state.phase).toBe('installing')
    await act(async () => { await hook.props.onCancel() })
    expect(actions.slice(-2)).toEqual(['install','cancel'])
    expect(calls.at(-2)?.body).toEqual({ action: 'install', provider: 'brush' })

    // 旧版服务返回不同引擎的结果或运行状态时，禁止复用该任务或导入旧资产。
    await render('former-service')
    remote = { ...done, provider: 'perfgs' }
    await act(async () => { await hook.refresh(); await hook.props.onImport() })
    expect(hook.props.state.result).toBeUndefined()
    expect(hook.props.state.error).toContain('不受支持')
    expect(onImported).toHaveBeenCalledTimes(1)
    remote = { ...base, provider: 'perfgs', phase: 'running', runId: 'previous-run' }
    await act(async () => { await hook.refresh() })
    expect(hook.props.state.phase).toBe('failed')
    expect(actions.at(-1)).toBe('GET')

    // 跨会话的延迟回执不能覆盖当前草稿。只读状态检查不触发下载。
    let resolveOld!: (value: unknown) => void
    delayed = new Promise(resolve => { resolveOld = resolve })
    let stale!: Promise<void>
    await act(async () => { stale = hook.refresh()! })
    await render('fresh')
    delayed = undefined
    remote = { ...base, provider: 'brush' }
    await act(async () => hook.addFiles(photos))
    await act(async () => { resolveOld({ ...done, provider: 'brush' }); await stale })
    expect(actions.slice(-2)).toEqual(['GET','GET'])
    expect(hook.props.state.files).toEqual(photos)
    expect(hook.props.state.result).toBeUndefined()
    await render('isolated')
    remote = { ...done, provider: 'brush' }
    await act(async () => { await hook.refresh() })
    expect(hook.props.state.result).toEqual(done.result)
    remote = { ...base, provider: 'brush', phase: 'running', runId: 'another-run' }
    await act(async () => { await hook.refresh() })
    expect(hook.props.state.phase).toBe('running')
    await act(async () => { await hook.props.onCancel() })
    expect(calls.at(-1)?.body).toEqual({ action: 'cancel', runId: 'another-run' })
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
}, 15000)
