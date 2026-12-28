import { test, expect, mock } from 'bun:test'
import { createRequire } from 'node:module'
import { sandDefaults, type SandView } from '../src/sand3d-contract.ts'
import type { useSand3D } from '../src/use-sand3d.ts'

const uninstalled: SandView = { installed: false, phase: 'idle', modelReady: false }
const ready: SandView = { installed: true, phase: 'idle', modelReady: true, route: 'test-route/model' }
const built: SandView = { ...ready, runId: 'build-1', phase: 'done', spec: sandDefaults.table,
  result: { faces: 800, vertices: 360, bytes: 10240, boundsMm: [1200, 600, 750], formats: ['glb','usda','zip'] } }
const imported: SandView = { ...built, phase: 'imported', asset: { resourceId: 'new-table', version: 1 } }

function pending() {
  let resolve!: (view: SandView) => void
  const wait = new Promise<SandView>(done => { resolve = done })
  return { resolve, wait }
}

async function mount() {
  const req = createRequire(new URL('../../../.upstream/deepseek-harness-0.4.0-rc.1/package.json', import.meta.url))
  const { JSDOM } = req('jsdom')
  const dom = new JSDOM('<!doctype html><main></main>')
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const key of ['window', 'document', 'Node', 'HTMLElement', 'navigator', 'IS_REACT_ACT_ENVIRONMENT']) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : dom.window[key] })
  }
  const previews: string[] = []
  const dispose = mock(() => {})
  mock.module('@lyapunov/viewer/client', () => ({
    createViewer: (opts: { resolveResource: () => string }) => ({
      setScene: async () => { previews.push(opts.resolveResource()) },
      setNavigationMode() {}, setDisplaySettings() {}, focus() {}, dispose,
    }),
  }))
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { useSand3D: useDraft } = await import('../src/use-sand3d.ts')
  const { Sand3DPanel } = await import('../src/sand3d-panel.tsx')
  const host = document.querySelector('main')!
  const root = createRoot(host)
  const calls: { session: string; data: Record<string, unknown> }[] = []
  const replies = new Map<string, SandView | Promise<SandView> | Error>()
  const onImported = mock(async (_asset: NonNullable<SandView['asset']>) => {})
  let hook!: ReturnType<typeof useSand3D>
  function Fixture({ session, readonly, visible, en }: { session: string; readonly: boolean; visible: boolean; en: boolean }) {
    const api = {
      request: async <T,>(path: string, init?: RequestInit): Promise<T> => {
        expect(path).toBe('sand3d')
        const data = init?.method === 'GET' ? { action: 'GET' } : JSON.parse(String(init?.body))
        const reply = replies.get(data.action)
        calls.push({ session, data })
        if (!reply || reply instanceof Error) throw reply ?? Error('未授权请求')
        return await reply as T
      },
      mediaURL: (path: string, q: Record<string,string | undefined>) => path + '/' + session + '/' + q.runId + '/' + q.format,
    }
    hook = useDraft({ api, sessionId: session, readOnly: readonly, tr: (zh, english) => en ? english : zh, onImported })
    return visible ? createElement(Sand3DPanel, { key: session, ...hook.props }) : null
  }
  const render = (session = 'A', readonly = false, visible = true, en = false) =>
    act(async () => root.render(createElement(Fixture, { session, readonly, visible, en })))
  const el = (key: string) => host.querySelector<HTMLInputElement>('[data-testid="sand3d-' + key + '"]')!
  const click = (key: string) => act(async () => { el(key).click() })
  const change = (key: string, value: string) => act(async () => {
    const field = el(key)
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value')!.set!.call(field, value)
    field.dispatchEvent(new dom.window.Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })
  const cleanup = async () => {
    await act(async () => root.unmount())
    dom.window.close()
    for (const [key, d] of saved) {
      if (d) Object.defineProperty(globalThis, key, d)
      else Reflect.deleteProperty(globalThis, key)
    }
    mock.restore()
  }
  return { render, calls, replies, onImported, cleanup, act, el, click, change, host, dispose, previews, draft: () => hook }
}

test('sand3d 打开只查状态，无模型可手动配置，安装后生成预览并显式导入', async () => {
  const f = await mount()
  try {
    f.replies.set('GET', uninstalled)
    await f.render('A', false, false)
    expect(f.calls).toHaveLength(0)
    await f.render()
    expect(f.calls.map(v => v.data.action)).toEqual(['GET'])
    expect(f.el('install').disabled).toBe(false)
    await f.change('prompt', '生成一张桌子')
    expect(f.el('draft').disabled).toBe(true)
    await f.change('kind','table')
    expect(f.el('width').value).toBe('1200')
    await f.change('height','800')
    await f.render('A', false, false)
    await f.render()
    expect(f.el('height').value).toBe('800')
    f.replies.set('install', { ...ready, modelReady: false })
    await f.click('install')
    expect(f.el('height').value).toBe('800')
    expect(f.calls.at(-1)?.data).toEqual({ action: 'install' })
    await f.change('height','750')
    f.replies.set('generate', built)
    await f.click('generate')
    expect(f.calls.at(-1)?.data).toEqual({ action: 'generate', spec: sandDefaults.table })
    expect(f.previews).toEqual(['sand3d/A/build-1/glb'])
    expect(f.host.querySelectorAll('a[download]')).toHaveLength(3)
    expect(f.host.textContent).toContain('1200 × 600 × 750 mm')
    expect(f.onImported).not.toHaveBeenCalled()
    f.replies.set('import', imported)
    await f.act(async () => { await Promise.all([f.draft().props.onStart('import'), f.draft().props.onStart('import')]) })
    expect(f.calls.filter(v => v.data.action === 'import')).toHaveLength(1)
    expect(f.calls.at(-1)?.data).toEqual({ action: 'import', runId: 'build-1' })
    expect(f.onImported).toHaveBeenCalledWith(imported.asset!)
    expect(f.el('import')).toBeNull()
    await f.change('width','990')
    expect(f.dispose).toHaveBeenCalled()
    expect(f.el('viewer')).toBeNull()
    f.replies.set('GET', imported)
    await f.click('refresh')
    expect(f.el('width').value).toBe('990')
    expect(f.el('viewer')).toBeNull()
  } finally { await f.cleanup() }
})

test('sand3d 会话模型只生成参数，允许校正，阻断越界几何和只读会话的提交', async () => {
  const f = await mount()
  try {
    f.replies.set('GET', ready)
    await f.render()
    expect(f.el('route').textContent).toBe(ready.route!)
    f.replies.set('draft', { ...ready, phase: 'drafted', runId: 'draft-1', spec: { ...sandDefaults.plate, width: 140 } })
    await f.change('prompt','  宽 140 mm 的安装板  ')
    await f.click('draft')
    expect(f.calls.at(-1)?.data).toEqual({ action:'draft', prompt:'宽 140 mm 的安装板' })
    expect(f.el('width').value).toBe('140')
    expect(f.calls).toHaveLength(2)
    await f.change('holePitch','138')
    expect(f.el('generate').disabled).toBe(true)
    expect(f.host.textContent).toContain('边界')
    await f.change('holePitch','100')
    await f.change('holeDiameter','5.5')
    expect(f.el('generate').disabled).toBe(false)
    await f.change('width','')
    expect(f.el('generate').disabled).toBe(true)
    await f.change('width','150')
    await f.render('A',true)
    expect(f.el('generate').disabled).toBe(true)
    await f.act(async () => { await f.draft().props.onStart('generate') })
    expect(f.calls).toHaveLength(2)
    await f.render('A',false,true,true)
    expect(f.el('width').value).toBe('150')
    expect(f.el('draft').textContent).toContain('session model')
    await f.change('kind','door')
    expect(f.el('holePitch')).toBeNull()
    expect(f.el('depth').value).toBe('38')
  } finally { await f.cleanup() }
})

test('sand3d 取消等待运行编号，重复点击不重发，切换会话后不采纳迟到草稿和导入', async () => {
  const f = await mount()
  try {
    f.replies.set('GET', ready)
    await f.render()
    const generating = pending()
    f.replies.set('generate', generating.wait)
    f.replies.set('cancel', { ...ready, phase: 'cancelled', runId: 'gen-1' })
    await f.click('generate')
    await f.click('cancel')
    expect(f.el('cancel').disabled).toBe(true)
    await f.act(async () => generating.resolve({ ...ready, phase: 'generating', runId: 'gen-1' }))
    expect(f.calls.at(-1)?.data).toEqual({ action: 'cancel', runId: 'gen-1' })
    expect(f.host.textContent).toContain('已取消')
    const late = pending()
    f.replies.set('draft', late.wait)
    await f.change('prompt', '给工作区 A 的桌子')
    await f.click('draft')
    await f.render('B')
    await f.act(async () => late.resolve({ ...ready, phase: 'drafted', runId: 'A1', spec: sandDefaults.table }))
    expect(f.el('kind').value).toBe('plate')
    expect(f.el('prompt').value).toBe('')
    f.replies.set('generate', built)
    await f.click('generate')
    const lateImport = pending()
    f.replies.set('import', lateImport.wait)
    await f.click('import')
    f.replies.set('GET', new Error('状态暂不可用'))
    await f.render('C')
    await f.act(async () => lateImport.resolve(imported))
    expect(f.onImported).not.toHaveBeenCalled()
    expect(f.host.textContent).toContain('状态暂不可用')
    f.replies.set('GET', ready)
    await f.click('refresh')
    expect(f.el('generate').disabled).toBe(false)
  } finally { await f.cleanup() }
})

test('sand3d 创建请求超时后保留描述，不会把刷新当作再次调用模型', async () => {
  const f = await mount()
  try {
    f.replies.set('GET', ready)
    await f.render()
    f.replies.set('draft', new Error('网络请求超时'))
    await f.change('prompt', '两孔相距 90 毫米')
    await f.click('draft')
    expect(f.el('cancel')).toBeNull()
    expect(f.el('prompt').value).toBe('两孔相距 90 毫米')
    expect(f.el('draft').disabled).toBe(true)
    expect(f.host.textContent).toContain('网络请求超时')
    f.replies.set('GET', { ...ready, phase: 'drafted', runId:'draft-9', spec:sandDefaults.plate })
    await f.click('refresh')
    expect(f.calls.map(x => x.data.action)).toEqual(['GET', 'draft', 'GET'])
    expect(f.el('draft').disabled).toBe(false)
    expect(f.host.textContent).toContain('已填入参数')
  } finally { await f.cleanup() }
})

test('sand3d 轮询真实回执，关闭面板不重复提交，错误任务编号不能覆盖当前结果', async () => {
  const f = await mount()
  try {
    f.replies.set('GET', ready)
    await f.render()
    f.replies.set('generate', { ...ready, phase: 'generating', runId:'build-1', progress:.25 })
    await f.click('generate')
    expect(f.host.querySelector('progress')?.value).toBe(.25)
    expect(f.el('kind').disabled).toBe(true)
    f.replies.set('GET', { ...built, runId:'some-other-task' })
    await f.act(async () => { await new Promise(resolve => setTimeout(resolve, 1200)) })
    expect(f.host.textContent).toContain('任务已切换')
    expect(f.el('viewer')).toBeNull()
    f.replies.set('GET', built)
    await f.click('refresh')
    expect(f.el('import').disabled).toBe(false)
    await f.render('A',false,false)
    await f.render()
    expect(f.calls.filter(x=>x.data.action==='generate')).toHaveLength(1)
    expect(f.previews).toEqual(['sand3d/A/build-1/glb','sand3d/A/build-1/glb'])
  } finally { await f.cleanup() }
})
