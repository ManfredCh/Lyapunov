import { test, expect } from 'bun:test'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import { defaultPreferences, PREFERENCES_NAMESPACE } from '../src/preferences.ts'

test('通用设置中语言旁的下载区域独立切换，核对来源、只读状态和写入失败', async () => {
  const sdk = createRequire(new URL('../../../.upstream/deepseek-harness-0.4.0-rc.1/package.json', import.meta.url))
  const { JSDOM } = sdk('jsdom')
  const dom = new JSDOM('<!doctype html><main></main>', { url: 'http://fixture.invalid/', pretendToBeVisual: true })
  dom.window.HTMLElement.prototype.scrollIntoView ??= () => {}
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const k of ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'HTMLIFrameElement',
    'HTMLButtonElement', 'HTMLInputElement', 'MutationObserver', 'KeyboardEvent', 'Event', 'MouseEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT']) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
    Object.defineProperty(globalThis, k, { configurable: true, value: k === 'IS_REACT_ACT_ENVIRONMENT' ? true : dom.window[k] })
  }
  // SDK 和产品分开安装，以同一份 React 调度器载入真实原生菜单。
  const dir = await mkdtemp(join(tmpdir(), 'lyapunov-download-region-'))
  const rootDir = join(import.meta.dirname, '../../..')
  await symlink(join(rootDir, 'node_modules'), join(dir, 'node_modules'), 'dir')
  const primitive = join(rootDir, '.upstream/deepseek-harness-0.4.0-rc.1/packages/client/ui-primitives/src/client/index.ts')
  const built = await Bun.build({
    entrypoints: [join(import.meta.dirname, '../src/download-region.tsx')],
    target: 'bun', format: 'esm',
    plugins: [{ name: 'settings-react', setup(builder) {
      builder.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, args => ({ path: Bun.resolveSync(args.path, rootDir), external: true }))
      builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives(?:\/client)?$/ }, () => ({ path: primitive }))
    } }],
  })
  if (!built.success) throw new AggregateError(built.logs, '原生下载区域控件编译失败')
  const bundle = join(dir, 'region.mjs')
  await writeFile(bundle, await built.outputs.find(f => f.path.endsWith('.js'))!.text())
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { applyDownloadRegion, DownloadRegionRow, useDownloadRegion }: typeof import('../src/download-region.tsx') = await import(bundle)
  const main = document.querySelector('main')!
  const root = createRoot(main)
  let state = { status: 'ready', value: { ...defaultPreferences }, writable: true, revision: 4 }
  let language = 'zh', writableResponse = true
  const subs = new Set<() => void>(), langs = new Set<() => void>()
  const publish = () => subs.forEach(fn => fn())
  const requests: unknown[] = []
  const form = {
    getSnapshot: () => state,
    subscribe(fn: () => void) { subs.add(fn); return () => subs.delete(fn) },
    async mutate(ops: { value: 'zh_CN' | 'en_US' }[], revision: number) {
      requests.push([ops, revision])
      if (!writableResponse || revision !== state.revision) return false
      state = { ...state, revision: state.revision + 1, value: { ...state.value, downloadRegion: ops[0]!.value } }
      publish()
      return true
    },
  }
  const ctx = {
    inject(_: unknown, fn: (owner: unknown) => void) { fn(ctx) },
    locale: {
      getSnapshot: () => ({ active: language }),
      subscribe(fn: () => void) { langs.add(fn); return () => langs.delete(fn) },
    },
    get(key:string) { return key==='configForms' ? this.configForms : undefined },
    configForms: { get(ns: string) { expect(ns).toBe(PREFERENCES_NAMESPACE); return form } },
    slots: {
      inject(slot: string, fn: () => void) { expect(slot).toBe('settings.general.item'); fn() },
      register(info: { name: string; order: number; inject(): never }, view: typeof DownloadRegionRow) {
        expect(info.name).toBe('settings.general.item')
        expect(info.order).toBeGreaterThan(0)
        expect(info.order).toBeLessThan(10)
        expect(view).toBe(DownloadRegionRow)
        function RegionProbe() { return createElement('output', { 'data-query': true }, useDownloadRegion(ctx as unknown as Context) ?? 'pending') }
        root.render(createElement('section', null, createElement(view, info.inject()), createElement(RegionProbe)))
      },
    },
  }
  const trigger = () => main.querySelector<HTMLButtonElement>('button[aria-haspopup=menu]')!
  const workbench = () => main.querySelector('[data-query]')?.textContent
  const links = () => Array.from(main.querySelectorAll<HTMLAnchorElement>('a')).map(a => a.href)
  const select = async (code: string) => {
    await act(async () => trigger().click())
    const option = Array.from(document.querySelectorAll<HTMLButtonElement>('[role=menuitem]')).find(btn => btn.textContent?.includes(code))
    expect(option).toBeDefined()
    await act(async () => option!.click())
  }
  try {
    await act(async () => applyDownloadRegion(ctx as unknown as Context))
    expect(trigger().getAttribute('aria-label')).toBe('下载区域')
    expect(trigger().textContent).toContain('en_US')
    expect(links()).toContain('https://pypi.org/simple')
    expect(workbench()).toBe('en_US')
    expect(links()).toContain('https://huggingface.co/')
    expect(links()).not.toContain('https://hf-mirror.com/')
    expect(main.textContent).toContain('huggingface.co 官方站点')
    await select('zh_CN')
    expect(requests).toEqual([[[{ op: 'set', path: ['downloadRegion'], value: 'zh_CN' }], 4]])
    expect(trigger().textContent).toContain('zh_CN')
    expect(language).toBe('zh')
    expect(workbench()).toBe('zh_CN')
    expect(links()).not.toContain('https://huggingface.co/')
    expect(links()).toContain('https://pypi.tuna.tsinghua.edu.cn/simple')
    expect(links()).toContain('https://hf-mirror.com/')
    expect(links().every(link => new URL(link).protocol === 'https:')).toBe(true)
    await act(async () => { language = 'en'; langs.forEach(fn => fn()) })
    expect(trigger().getAttribute('aria-label')).toBe('Download region')
    expect(trigger().textContent).toContain('zh_CN')
    expect(requests).toHaveLength(1)
    expect(workbench()).toBe('zh_CN')
    expect(main.textContent).toContain('hf-mirror.com mirror')
    writableResponse = false
    await select('en_US')
    expect(main.querySelector('[role=alert]')?.textContent).toContain('not saved')
    expect(trigger().textContent).toContain('zh_CN')
    expect(workbench()).toBe('zh_CN')
    writableResponse = true
    await select('en_US')
    expect(main.querySelector('[role=alert]')).toBeNull()
    expect(workbench()).toBe('en_US')
    expect(links()).toContain('https://huggingface.co/')
    expect(links()).not.toContain('https://hf-mirror.com/')
    expect(trigger().textContent).toContain('en_US')
    await act(async () => { state = { ...state, writable: false }; publish() })
    expect(trigger().disabled).toBe(true)
    expect(main.querySelector('[role=status]')?.textContent).toContain('read-only')
    await act(async () => { state = { ...state, status: 'loading' }; publish() })
    expect(links()).toHaveLength(0)
    expect(trigger().disabled).toBe(true)
    await act(async () => { state = { ...state, status: 'unavailable' }; publish() })
    expect(trigger().textContent).toContain('Unavailable')
    expect(workbench()).toBe('pending')
    expect(links()).toHaveLength(0)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    await rm(dir, { force: true, recursive: true })
    for (const [k, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, k, descriptor)
      else Reflect.deleteProperty(globalThis, k)
    }
  }
})
