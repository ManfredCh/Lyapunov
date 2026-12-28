import { test, expect } from 'bun:test'
import { createRequire } from 'node:module'
import type { ControlCanvas } from '../../robot-workflows/src/control-canvas.ts'

const sdk = createRequire(new URL('../../../.upstream/deepseek-harness-0.4.0-rc.1/package.json', import.meta.url))
test('画布拖动仅松开提交，点击及拖线共用编译校验，键盘编辑、托盘和只读隔离', async () => {
  const { JSDOM } = sdk('jsdom')
  const dom = new JSDOM('<main></main>')
  const old = new Map<string, PropertyDescriptor | undefined>()
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'IS_REACT_ACT_ENVIRONMENT']) {
    old.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : dom.window[key], configurable: true, writable: true })
  }
  const { act, useState } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { ControlCanvasStage } = await import('../src/control-canvas-stage.tsx')
  const host = document.querySelector('main')!
  const root = createRoot(host)
  let changes = 0
  let canvas: ControlCanvas = { version: 1, name: '测试', nodes: [
    { id: 'a', kind: 's0', label: '动作', config: {}, x: 0, y: 0 },
    { id: 'b', kind: 'robot', label: '目标', config: {}, x: 300, y: 0 },
  ], edges: [] }
  const drops: unknown[] = []
  function Harness({ locked }: { locked: boolean }) {
    const [current, update] = useState(canvas)
    const [selected, select] = useState<string>()
    return <ControlCanvasStage canvas={current} selectedId={selected} onSelect={select}
      onChange={next => { changes++; canvas = next; update(next) }} tr={zh => zh}
      readOnly={locked} onDropNode={(...args) => drops.push(args)}/>
  }
  const get = (selector: string) => host.querySelector(selector)!
  function fire(selector: string, type: string, x = 0, y = 0, key = '') {
    act(() => {
      const event = new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y })
      Object.assign(event, { pointerId: 1, key, dataTransfer: { getData: () => '{"kind":"s2","config":{"preset":"test"}}' } })
      get(selector).dispatchEvent(event)
    })
  }
  const node = '[data-node="a"]', output = '[aria-label="动作 · 输出"]', input = '[aria-label="目标 · 输入"]'
  try {
    act(() => root.render(<Harness locked={false}/>))
    get('svg').setPointerCapture = () => {}
    fire(node, 'pointerdown')
    fire('svg', 'pointermove', 30, 40)
    expect(get(node).getAttribute('transform')).toBe('translate(30 40)')
    expect(changes).toBe(0)
    fire('svg', 'pointerup', 30, 40)
    expect(changes).toBe(1)
    expect(canvas.nodes[0].x).toBe(30)
    fire(node, 'keydown', 0, 0, 'ArrowRight')
    expect(canvas.nodes[0].x).toBe(32)
    fire(output, 'click')
    fire(input, 'click')
    expect(canvas.edges).toHaveLength(1)
    fire(output, 'click')
    fire(input, 'click')
    expect(changes).toBe(3)
    expect(get('[role=status]').textContent).toContain('无法连接')
    fire('[data-edge]', 'keydown', 0, 0, 'Delete')
    expect(canvas.edges).toHaveLength(0)
    fire(output, 'pointerdown', 216, 89)
    fire('svg', 'pointerup', 300, 49)
    expect(canvas.edges).toHaveLength(1)
    fire('svg', 'drop', 192, 149)
    expect(drops).toEqual([['s2', 100, 100, { preset: 'test' }]])
    act(() => root.render(<Harness locked/>))
    fire(node, 'keydown', 0, 0, 'Delete')
    fire('svg', 'drop', 192, 149)
    expect(drops).toHaveLength(1)
    expect(changes).toBe(5)
    act(() => root.render(<Harness locked={false}/>))
    fire(node, 'keydown', 0, 0, 'Delete')
    expect(canvas.nodes).toHaveLength(1)
    expect(canvas.edges).toHaveLength(0)
  } finally {
    act(() => root.unmount())
    dom.window.close()
    for (const [key, descriptor] of old) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
