import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import { CANVAS_KINDS, type ControlCanvas } from '../../robot-workflows/src/control-canvas.ts'
import { newCanvasNode } from '../../robot-workflows/src/canvas-compiler.ts'
import { G1_TEMPLATES } from '../../robot-workflows/src/g1-templates.ts'
import { parseCanvasDocument, serializeCanvasDocument, useCanvasDocument } from '../src/control-canvas-document.ts'

function blank(name = ''): ControlCanvas {
  return { version: 1, name, nodes: [], edges: [] }
}

test('五套模板与未接线的各类新节点、受限程序、反馈参数均可往返', () => {
  const canvas = blank('草稿')
  canvas.nodes = CANVAS_KINDS.map(kind => newCanvasNode(kind, -2.5, 100))
  canvas.nodes.push({ ...newCanvasNode('s0', 0, 0), config: { program: 'move("arm", 0.1)\npolicy(1,0,0,0)\nvla(1)' } })
  canvas.nodes.push(newCanvasNode('s2', 0, 0, { source: 'custom', settings: '{"maxSpeed":0.8}' }))
  for (const item of [canvas, ...G1_TEMPLATES.map(t => t.canvas)]) {
    expect(parseCanvasDocument(serializeCanvasDocument(item))).toEqual(item)
  }
})

test('拒绝重复键、超限、意外字段、凭据、错误来源和任意脚本', () => {
  const text = JSON.stringify(blank())
  expect(() => parseCanvasDocument(text.replace('{', '{"na\\u006de":"dup",'))).toThrow()
  expect(() => parseCanvasDocument(text.replace('{', '{"__proto__":{},'))).toThrow()
  expect(() => parseCanvasDocument(JSON.stringify(blank('汉'.repeat(90000))))).toThrow('256 KiB')
  const node = newCanvasNode('s0', 0, 0)
  for (const invalid of [
    { id: 1 }, { id: 'a'.repeat(129) }, { x: 1e12 }, { y: null }, { extra: true },
    { config: { program: 'fetch("url")' } }, { config: { commands: [{ seconds: 0 }] } },
    { kind: 'policy', config: { source: 'session' } }, { kind: 'robot', config: { token: 'x' } },
    { kind: 's2', config: { source: 'custom', settings: '{"maxSpeed":0.2,"maxSpeed":0.8}' } },
    { kind: 's2', config: { source: 'session', focus: 'Bearer sample' } },
  ]) expect(() => parseCanvasDocument(JSON.stringify({ ...blank(), nodes: [{ ...node, ...invalid }] }))).toThrow()
  expect(() => serializeCanvasDocument({ ...blank(), nodes: [node, node] })).toThrow()
  expect(() => serializeCanvasDocument({ ...blank(), nodes: Array.from({ length: 65 }, () => newCanvasNode('s0', 0, 0)) })).toThrow()
})

test('未完成链可保存，环、重复边标识和缺失端点不可保存', () => {
  const a = newCanvasNode('s0', 0, 0), b = newCanvasNode('s0', 100, 0)
  const edge = { id: 'ab', from: a.id, to: b.id }
  const canvas = { ...blank(), nodes: [a, b], edges: [edge] }
  expect(parseCanvasDocument(serializeCanvasDocument(canvas))).toEqual(canvas)
  for (const extra of [{ ...edge, from: 'missing', id: 'missing' }, { id: 'ba', from: b.id, to: a.id }, edge])
    expect(() => serializeCanvasDocument({ ...canvas, edges: [edge, extra] })).toThrow()
})

test('只有主动保存才写入，撤销重做与恢复按作用域隔离，过期回调无效', async () => {
  const req = createRequire(new URL('../../../.upstream/deepseek-harness-0.4.0-rc.1/package.json', import.meta.url))
  const { JSDOM } = req('jsdom')
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://fixture.invalid' })
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const key of ['window', 'document', 'localStorage', 'IS_REACT_ACT_ENVIRONMENT']) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] ?? true })
  }
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root')!)
  let doc!: ReturnType<typeof useCanvasDocument>
  function Probe({ scope }: { scope: string }) {
    doc = useCanvasDocument(scope, () => blank(scope))
    return null
  }
  const render = (scope: string) => act(async () => root.render(createElement(Probe, { scope })))
  try {
    await render('A')
    await act(() => doc.change(blank('A1')))
    await render('A')
    expect(doc.canvas.name).toBe('A1')
    expect(localStorage.length).toBe(0)
    await act(doc.save)
    expect(doc.saved).toBe(true)
    await act(doc.undo)
    expect(doc.canvas.name).toBe('A')
    expect(doc.saved).toBe(false)
    await act(doc.redo)
    expect(doc.saved).toBe(true)
    const stale = doc
    await render('B')
    expect(doc.canUndo || doc.canRedo || doc.saved).toBe(false)
    await act(() => { stale.change(blank('A2')); stale.restore(); stale.save() })
    await act(doc.restore)
    expect(doc.error).toBeTruthy()
    expect(doc.canvas.name).toBe('B')
    await act(doc.save)
    expect(localStorage.length).toBe(2)
    await render('A')
    expect(doc.canvas.name).toBe('A')
    await act(doc.restore)
    expect(doc.canvas.name).toBe('A1')
    await act(doc.undo)
    await act(() => doc.change(blank('A3')))
    expect(doc.canRedo).toBe(false)
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

test('S1 预设作为提示，实际动作以已保存窗口为准；拒绝注入程序、超限速度及错误控制周期', () => {
  const skill = newCanvasNode('s1', 2, 3, { preset: 'forward' })
  const source = { ...blank(), nodes: [skill] }
  skill.config.commands![1]!.vx = 0.14
  expect(parseCanvasDocument(serializeCanvasDocument(source))).toEqual(source)
  for (const patch of [{ program: 'home()' }, { source: 'session' }, { preset: 'external' },
    { repeat: 0 }, { commands: [] }, { commands: [{ seconds: .03, vx: .1, vy: 0, yaw: 0 }] },
    { commands: [{ seconds: .02, vx: 1.01, vy: 0, yaw: 0 }] }]) {
    expect(() => parseCanvasDocument(JSON.stringify({ ...source, nodes: [
      { ...skill, config: { ...skill.config, ...patch } },
    ] }))).toThrow()
  }
})

test('只有 S2 可存放严格的视觉跟随参数，保留来源和单个机位',()=>{
  const live={camera:'@body',color:'red' as const,targetArea:.12,interval:5}
  const item=newCanvasNode('s2',10,20,{source:'session',live})
  const canvas={...blank(),nodes:[item]}
  expect(parseCanvasDocument(serializeCanvasDocument(canvas))).toEqual(canvas)
  for(const extra of [{color:'black'},{targetArea:.999},{interval:5.5},{camera:''},{camera:'file:///secret'},
    {camera:'x'.repeat(129)},{url:'secret'}])expect(()=>parseCanvasDocument(JSON.stringify({...canvas,nodes:[
    {...item,config:{...item.config,live:{...live,...extra}}}
  ]}))).toThrow()
  expect(()=>serializeCanvasDocument({...blank(),nodes:[newCanvasNode('s1',10,20,{live})]})).toThrow()
})

test('开放词汇以规范化目标导入导出，拒绝非法描述和隐式回退', () => {
  const live = { camera: '@body', color: 'blue' as const, targetArea: .12, interval: 4 }
  const item = newCanvasNode('s2', 5, 6, { source: 'session', live })
  const document = (query: unknown) => JSON.stringify({ ...blank(), nodes: [
    { ...item, config: { ...item.config, live: { ...live, query } } },
  ] })
  const canvas = parseCanvasDocument(document('  办公椅 office chair  '))
  expect(canvas.nodes[0]!.config.live).toEqual({ ...live, query: '办公椅 office chair' })
  const exported = serializeCanvasDocument(canvas)
  expect(parseCanvasDocument(exported)).toEqual(canvas)
  expect(parseCanvasDocument(document('椅'.repeat(120))).nodes[0]!.config.live?.query).toHaveLength(120)
  for (const q of ['', '   ', 'x'.repeat(121), '\nchair', 'chair\t', 'chair\x7f', 'x\u0085y', 'x\u200By', 'x\u2028y', 'Bearer sample', 1, null, { label: 'chair' }])
    expect(() => parseCanvasDocument(document(q))).toThrow()
})
