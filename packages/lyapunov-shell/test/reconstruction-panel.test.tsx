import { test, expect, mock } from 'bun:test'
import { createRequire } from 'node:module'
import type { ReconstructionState } from '../src/reconstruction-panel.tsx'

test('3DGS 面板隔离拖放、限制输入、回收预览并按真实阶段分发动作', async () => {
  const req = createRequire(new URL('../../../.upstream/deepseek-harness-0.4.0-rc.1/package.json', import.meta.url))
  const { JSDOM } = req('jsdom')
  const dom = new JSDOM('<main></main>')
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const key of ['window', 'document', 'Node', 'HTMLElement', 'navigator', 'IS_REACT_ACT_ENVIRONMENT']) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : dom.window[key] })
  }
  const create = mock(() => 'blob:preview'), revoke = mock(() => {})
  Object.assign(window.URL, { createObjectURL: create, revokeObjectURL: revoke })
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { ReconstructionPanel } = await import('../src/reconstruction-panel.tsx')
  const host = document.querySelector('main')!
  const root = createRoot(host)
  const props = {
    tr: (zh: string) => zh, onFiles: mock((_files: File[]) => {}), onRemove: mock((_i: number) => {}),
    onClear: mock(() => {}), onRun: mock((_options: unknown) => {}), onInstall: mock(() => {}),
    onImport: mock(() => {}), onRefresh: mock(() => {}), onCancel: mock(() => {}),
  }
  const photos = Array.from({ length: 13 }, (_, i) => new File(['123'], i + '.jpg'))
  const movie = new File(['video'], 'shot.mov')
  const render = (state: Partial<ReconstructionState>, readOnly = false) => act(async () => {
    root.render(createElement(ReconstructionPanel, { ...props, readOnly, state: {
      files: [], installed: true, engine: 'fixture', phase: 'idle', ...state,
    } }))
  })
  const button = (name: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === name)!
  const click = (name: string) => act(async () => button(name).click())
  const drop = (files: File[]) => act(async () => {
    const event = Object.assign(new window.Event('drop', { bubbles: true, cancelable: true }), { dataTransfer: { files } })
    expect(host.querySelector('.lya-recon')!.dispatchEvent(event)).toBe(false)
  })
  const leaked = mock(() => {})
  document.body.addEventListener('drop', leaked)
  try {
    await render({ installed: false })
    expect(host.querySelector('select[aria-label="重建引擎"]')).toBeNull()
    expect(host.textContent).not.toContain('PERF-GS')
    await render({ installed: false, engine: 'Brush 0.3 · COLMAP 4.2' })
    expect(host.textContent).toContain('Brush 0.3 · COLMAP 4.2')
    expect(host.textContent).toContain('引擎未安装')
    expect(props.onInstall).not.toHaveBeenCalled()
    await click('下载并安装引擎')
    expect(props.onInstall).toHaveBeenCalledTimes(1)
    await drop([...photos, movie])
    await drop([movie, movie])
    await drop([new File(['x'], 'test.txt')])
    expect(props.onFiles).not.toHaveBeenCalled()
    await drop(photos)
    expect(props.onFiles).toHaveBeenCalledWith(photos)
    await render({ files: photos })
    expect(host.textContent).toContain('39 B')
    expect(create).toHaveBeenCalledTimes(12)
    await click('下一页')
    expect(revoke).toHaveBeenCalledTimes(12)
    await click('×')
    expect(props.onRemove).toHaveBeenCalledWith(12)
    await click('长序列')
    await click('开始重建')
    expect(props.onRun).toHaveBeenCalledWith({ maxFrames: 1024, maxWidth: 1280, fps: 4, steps: 7000, mode: 'sequential' })
    const matching=host.querySelector('select')!
    await act(async()=>{matching.value='incremental';matching.dispatchEvent(new window.Event('change',{bubbles:true}))})
    await click('开始重建')
    expect(props.onRun).toHaveBeenCalledWith({maxFrames:1024,maxWidth:1280,fps:4,steps:7000,mode:'incremental'})
    await act(async()=>{matching.value='unordered';matching.dispatchEvent(new window.Event('change',{bubbles:true}))})
    expect(host.querySelector<HTMLInputElement>('input[min="8"]')!.value).toBe('300')
    await click('长序列')
    expect(matching.value).toBe('sequential')
    const input = host.querySelector<HTMLInputElement>('input[min="8"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, '7')
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    expect(button('开始重建').disabled).toBe(true)
    await click('快速预览')
    await render({ files: photos.slice(0, 7) })
    expect(button('开始重建').disabled).toBe(true)
    await render({ files: [movie] })
    expect(button('开始重建').disabled).toBe(false)
    expect(host.textContent).toContain('最大连通模型')
    expect(host.textContent).not.toContain('平均采样间隔')
    const clip = host.querySelector('video')!
    Object.defineProperty(clip, 'duration', { value: 1920 })
    await act(async () => { clip.dispatchEvent(new window.Event('loadedmetadata')) })
    expect(host.textContent).toContain('15.00 秒')
    await click('长序列')
    expect(host.textContent).toContain('1.88 秒')
    await render({ files: [movie], phase: 'running' })
    expect(matching.disabled).toBe(true)
    expect(host.querySelector('progress')).toBeNull()
    await drop(photos)
    await click('取消重建')
    expect(props.onCancel).toHaveBeenCalledTimes(1)
    await render({ phase: 'uploading', progress: 0.25 })
    expect(host.querySelector('progress')?.value).toBe(0.25)
    expect(host.textContent).not.toContain('平均采样间隔')
    await render({ phase: 'failed', error: 'fixture failure' })
    expect(host.querySelector('[role=alert]')?.textContent).toBe('fixture failure')
    const result = { cameras: 8, points: 56, gaussians: 350, bytes: 1024 }
    await render({ phase: 'done', result }, true)
    expect(matching.disabled).toBe(true)
    await drop(photos)
    expect(props.onFiles).toHaveBeenCalledTimes(1)
    expect(leaked).not.toHaveBeenCalled()
    expect(button('导入当前场景').disabled).toBe(true)
    await render({ phase: 'done', result: { ...result, frames: 12, cameraSeconds: 3.25, trainingSeconds: 1.24 } })
    expect(host.textContent).toContain('8 / 12')
    expect(host.textContent).toContain('部分视角未配准')
    expect(host.textContent).toContain('3.3 s')
    expect(host.textContent).toContain('1.2 s')
    await render({ phase: 'done', result })
    expect(host.textContent).not.toContain('部分视角未配准')
    await click('导入当前场景')
    expect(props.onImport).toHaveBeenCalledTimes(1)
    await render({ files: photos })
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
  expect(revoke.mock.calls.length).toBe(create.mock.calls.length)
})
