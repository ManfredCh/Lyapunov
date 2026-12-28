import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { ControlCanvasShelf } from '../src/control-canvas-shelf.tsx'

test('组件托盘区分同名实例，点击与拖拽一致，模板只回传 ID，只读禁止编辑', async () => {
  const requireUpstream = createRequire(new URL('../../../.upstream/deepseek-harness-0.4.0-rc.1/package.json', import.meta.url))
  const { JSDOM } = requireUpstream('jsdom')
  const dom = new JSDOM('<div id="root"></div>')
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const key of ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT']) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] ?? true })
  }
  const { act } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root')!)
  const added: unknown[] = []
  const templates: string[] = []
  const robots = ['left', 'right'].map(entityId => ({ name: 'G1', robot: 'unitree_g1', entityId }))
  const render = (readOnly = false, instances = robots) => act(async () => {
    root.render(<ControlCanvasShelf tr={zh => zh} readOnly={readOnly} robots={instances}
      activeTemplate="g1-shuttle" onAdd={(kind, config) => added.push({ kind, config })} onTemplate={id => templates.push(id)} />)
  })
  const buttons = (selector: string) => Array.from(document.querySelectorAll<HTMLButtonElement>(selector))
  try {
    await render()
    const nodes = buttons('[data-kind]')
    expect(nodes.map(node => node.dataset.kind)).toEqual(['robot', 'robot', 's2', 's0', 'policy', 'vla', 'wam', 's1', 's1', 's1', 's1', 's1'])
    const dragged: unknown[] = []
    for (const node of nodes) {
      node.click()
      const event = new dom.window.Event('dragstart', { bubbles: true })
      Object.defineProperty(event, 'dataTransfer', { value: {
        setData(type: string, value: string) {
          expect(type).toBe('application/x-lyapunov-control-node')
          dragged.push(JSON.parse(value))
        },
      } })
      node.dispatchEvent(event)
    }
    expect(added).toHaveLength(12)
    expect(buttons('[data-kind=s1]').map(el => el.dataset.skill)).toEqual(['stand','forward','turn','sidestep','custom'])
    expect(dragged).toEqual(added)
    expect(added[1]).toEqual({ kind: 'robot', config: { robot: 'unitree_g1', entityId: 'right' } })
    expect(buttons('[data-template]').map(el => el.querySelector('time')?.textContent)).toEqual(['3 s', '3.8 s', '4.8 s', '3.8 s', '4.6 s'])
    buttons('[aria-current=true]')[0]!.click()
    expect(templates).toEqual(['g1-shuttle'])
    await render(false, [])
    buttons('[data-kind=robot]')[0]!.click()
    expect(added.at(-1)).toEqual({ kind: 'robot', config: { robot: 'unitree_g1', entityId: '' } })
    await render(true)
    for (const node of buttons('button')) {
      expect(node.disabled).toBe(true)
      expect(node.draggable).toBe(false)
      node.click()
    }
    expect(added).toHaveLength(13)
    expect(templates).toEqual(['g1-shuttle'])
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
