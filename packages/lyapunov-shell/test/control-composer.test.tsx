import { expect, test } from 'bun:test'
import { createRequire } from 'node:module'
import type { CanvasKind, CanvasNode, ControlCanvas } from '../../robot-workflows/src/control-canvas.ts'
import type { ControlProfile, ControlTarget, DirectEvent, DirectStatus } from '../../robot-workflows/src/direct-program.ts'
import type { LayerPage } from '../src/control-composer.tsx'
import { Simulate } from '../../lyapunov-contracts/src/test-dom.ts'

const sdk = createRequire(new URL('../../../.upstream/deepseek-harness-0.4.0-rc.1/package.json', import.meta.url))

test('自动接线只选唯一或明确指定的目标，原草稿保持不变', async () => {
  const { addAndWire, placeNewNode, arrangeCanvas } = await import('../src/control-composer.tsx')
  const node = (kind: CanvasKind, id: string = kind): CanvasNode => ({ id, kind, x: 0, y: 0, label: id, config: {} })
  const empty: ControlCanvas = { version: 1, name: 'draft', nodes: [], edges: [] }
  const draft = ['wam', 'policy', 's2', 's0', 'robot'].reduce(
    (canvas, kind) => addAndWire(canvas, node(kind as CanvasKind)), empty)
  expect(draft.edges.map(e => e.from + '/' + e.to).sort()).toEqual(['policy/s0', 's0/robot', 's2/s0', 'wam/s2'])
  expect(empty.nodes).toHaveLength(0)
  expect(empty.edges).toHaveLength(0)
  const overlap=placeNewNode(draft,node('s0','new'))
  expect(Math.abs(overlap.x)>=206||Math.abs(overlap.y)>=118).toBe(true)
  const arranged=arrangeCanvas(draft)
  expect(arranged.edges).toEqual(draft.edges)
  expect(arranged.nodes.map(n=>n.config)).toEqual(draft.nodes.map(n=>n.config))
  expect(arrangeCanvas(arranged)).toEqual(arranged)
  for(const edge of arranged.edges){
    const parent=arranged.nodes.find(n=>n.id===edge.from)!
    const child=arranged.nodes.find(n=>n.id===edge.to)!
    expect(parent.x).toBeLessThan(child.x)
  }
  expect(issuedOverlaps(arranged)).toBe(0)
  function issuedOverlaps(graph:ControlCanvas){
    return graph.nodes.filter((n,i)=>graph.nodes.slice(0,i).some(o=>Math.abs(o.x-n.x)<206&&Math.abs(o.y-n.y)<118)).length
  }
  const extended = addAndWire(draft, node('s0', 'hold'))
  expect(extended.edges.map(e=>e.from+'/'+e.to).sort()).toEqual(['hold/robot','policy/s0','s0/hold','s2/s0','wam/s2'])
  expect(draft.edges.some(e=>e.from==='s0'&&e.to==='robot')).toBe(true)
  const inserted = addAndWire(extended, node('s0', 'middle'), 's0')
  expect(inserted.edges.some(e=>e.from==='s0'&&e.to==='middle')).toBe(true)
  expect(inserted.edges.some(e=>e.from==='middle'&&e.to==='hold')).toBe(true)
  expect(inserted.edges.some(e=>e.from==='hold'&&e.to==='robot')).toBe(true)
  const two = { ...empty, nodes: [node('s2', 'a'), node('s2', 'b')] }
  expect(addAndWire(two, node('wam')).edges).toHaveLength(0)
  const linked = addAndWire(two, node('wam'), 'b')
  expect(linked.edges).toMatchObject([{ from: 'wam', to: 'b' }])
  expect(addAndWire(linked, node('wam', 'other'), 'b').edges).toEqual(linked.edges)
})

async function mountComposer() {
  const { JSDOM } = sdk('jsdom')
  const dom = new JSDOM('<main></main>', { url: 'http://fixture.invalid/' })
  const old = new Map<string, PropertyDescriptor | undefined>()
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement',
    'SVGElement', 'Element', 'Node', 'Event', 'MouseEvent', 'IS_REACT_ACT_ENVIRONMENT']) {
    old.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true,
      value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : dom.window[key] })
  }
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { ControlComposer } = await import('../src/control-composer.tsx')
  const host = document.querySelector('main')!
  const root = createRoot(host)
  const identity = { provider: 'fixture', modelId: 'walking', revision: 'v1' }
  const instance = { name: 'G1', entityId: 'g1-1', robot: 'unitree_g1', policy: identity }
  const sceneId = 'scene-a'
  const before: ControlTarget = { sceneId, entityId: instance.entityId, worldId: 'first', expectedGeneration: 1, expectedRevision: 4 }
  const rebuilt = { ...before, worldId: 'rebuilt', expectedGeneration: 2 }
  const activation = {
    status: 'ACTIVE_MATCHED', identity, snapshot: { sceneId, revision: 4 },
    world: { sceneId, worldId: rebuilt.worldId, worldGeneration: 2, appliedSceneRevision: 4 },
    match: { ...identity, sceneId, entityId: instance.entityId, worldId: rebuilt.worldId, worldGeneration: 2,
      status: 'MATCHED', sceneRevision: 4 },
  }
  const calls: { name: string; input: Record<string, unknown> }[] = []
  const actions = () => calls.map(({ name, input }) => name === 'robot_direct' ? input.action : name)
  const activated: unknown[] = []
  const opened: string[] = []
  let control: DirectStatus | null = null
  let loads = 0
  const settings = {
    manual: false, readOnly: false, scope: 'session-a', robots: [instance], target: undefined as ControlTarget | undefined,
    pauseLoad: undefined as Promise<void> | undefined,
    finishOnStart: false, staleSteer: false,
    draft: async (): Promise<unknown> => { throw Error('未预期的草稿请求') },
  }
  async function command(name: string, input: Record<string, unknown>) {
    calls.push({ name, input })
    if (name === 'policy_load_state') return { ready: false, applyEligible: true }
    if (name === 'policy_activate') return activation
    if (name !== 'robot_direct') throw Error('未预期命令 ' + name)
    if (input.action === 'draft') return settings.draft()
    if (input.action === 'vision') return { available: true }
    if (input.action === 'load') {
      if (settings.pauseLoad) await settings.pauseLoad
      control = {
        ...rebuilt, controlId: 'control-' + ++loads, phase: 'loaded', owner: 'human', intent: 0,
        profile: input.profile as ControlProfile, joints: [], home: [], gripper: false,
        focus: '', step: 0, decisions: 0, history: [],
        feedback: { frameId: 'f1', stepIndex: 3, simTime: 0.03, positions: [] },
      }
    } else {
      if (!control || input.controlId !== control.controlId) throw Error('控制身份不匹配')
      if (input.action !== 'start' && input.action !== 'stop' && input.action !== 'steer') throw Error('未预期动作 ' + input.action)
      if (input.action === 'steer' && settings.staleSteer) return { ...control, expectedGeneration: 99 }
      const intent=control.intent+1
      const events=[...(control.events??[])]
      const add=(layer:DirectEvent['layer'],kind:DirectEvent['kind'],text:string)=>events.push({
        layer,kind,text,intent,seq:events.length+1,at:1700000000000+events.length,round:1,
      })
      if(input.action==='stop')add('human','stop','停止请求')
      else {
        add('human','goal','收到目标')
        add('S2','observe','新观测')
        add('S2','plan','已核对下一段')
        add('S1','feedback','视觉采样')
        add('S0','act','执行')
        add('WAM','feedback','预测')
        add('VLA','feedback','动作回执')
      }
      control = { ...control, intent,events,focus:String(input.focus??''),phase: input.action === 'stop' ? 'stopped' : settings.finishOnStart ? 'completed' : 'running',
        intentSource: input.action === 'steer' ? 'local-gait' : 'model',
        pendingCall: input.action === 'start' ? 'policy(1,0.2,0,0)' : undefined,
        redirectMs: input.action === 'steer' ? 25.2 : undefined }
    }
    return control
  }
  const draw = (mode: LayerPage = 'canvas') => act(async () => {
    root.render(createElement(ControlComposer, {
      scope: settings.scope, mode, robots: settings.robots, selected: instance.entityId, target: settings.target ?? (settings.manual ? rebuilt : before),
      manual: settings.manual, readOnly: settings.readOnly, command, tr: zh => zh, onOpen: page => opened.push(page),
      read: async () => ({ control }), onActivated: result => activated.push(result),
    }))
  })
  const get = (id: string) => {
    const el = host.querySelector<HTMLElement>('[data-testid="' + id + '"]')
    if (!el) throw Error('找不到 ' + id + ' · ' + host.querySelector('[data-testid="canvas-state"]')?.textContent)
    return el
  }
  const click = (id: string) => act(async () => { get(id).click() })
  const change = (id: string, value: string) => act(async () => { Simulate.change(get(id), { target: { value } }) })
  async function code() {
    if (get('canvas-tab-code').getAttribute('aria-pressed') !== 'true') await click('canvas-tab-code')
    return get('canvas-code').querySelector('pre')?.textContent
  }
  function close() {
    act(() => root.unmount())
    dom.window.close()
    for (const [key, desc] of old) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
  return { close, act, host, settings, draw, click, get, change, code, calls, actions, opened, identity, instance, activated, activation, before, rebuilt }
}

function composerTest(name: string, run: (f: Awaited<ReturnType<typeof mountComposer>>) => Promise<void>) {
  test(name, async () => {
    const fixture = await mountComposer()
    try { await run(fixture) } finally { fixture.close() }
  })
}

composerTest('G1 画布离线走查：模板、独立编辑页、准备、检查、显式执行、停止及切换会话', async ({
  act, host, settings, draw, click, get, change, code, calls, actions, opened, identity, activated, activation, before, rebuilt,
}) => {
  await draw()
  expect(await code()).toBe('policy(3,0,0,0)')
  if (get('canvas-palette').getAttribute('aria-pressed') !== 'true') await click('canvas-palette')
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-template="g1-forward"]')!.click() })
  expect(await code()).toBe('policy(0.8,0,0,0)\npolicy(2,0.2,0,0)\npolicy(1,0,0,0)')
  expect(calls).toEqual([])

  await draw('s0')
  expect(get('robot-s0-page').contains(get('canvas-command-1-vx'))).toBe(true)
  await change('canvas-command-1-vx', '0.15')
  await draw('s2')
  expect(get('robot-s2-page').contains(get('canvas-focus'))).toBe(true)
  await change('canvas-focus', '只作说明，不替代动作')
  await draw('wam')
  expect(get('robot-wam-page').contains(get('canvas-source'))).toBe(true)
  await change('canvas-source', 'custom')
  await change('canvas-settings', '{"horizonS":0.3}')
  await click('layer-to-canvas')
  expect(opened).toEqual(['canvas'])
  await draw()
  expect(host.querySelectorAll('[data-edge]')).toHaveLength(4)
  const program = await code()
  expect(program).toContain('policy(2,0.15,0,0)')
  expect(calls).toEqual([])

  await click('canvas-prepare')
  expect(actions()).toEqual(['policy_load_state', 'policy_activate'])
  expect(calls[1]!.input).toMatchObject({ ...before, identity })
  expect(activated).toEqual([activation])
  settings.manual = true
  settings.readOnly = true
  await draw()
  for (const id of ['canvas-run', 'canvas-check', 'canvas-name']) expect(get(id).matches(':disabled')).toBe(true)
  await click('canvas-run')
  expect(calls).toHaveLength(2)
  settings.readOnly = false
  await draw()
  await click('canvas-check')
  expect(actions()).toEqual(['policy_load_state', 'policy_activate', 'load'])
  expect(calls[2]!.input).toMatchObject({ ...rebuilt, profile: {
    program, planner: 'local', policy: identity, supervisor: { source: 'builtin', focus: '只作说明，不替代动作' },
    wam: { source: 'custom', settings: '{"horizonS":0.3}' },
  } })
  expect(get('canvas-state').textContent).toContain('未执行动作')
  await click('canvas-run')
  // 检查与启动的目标配置完全一致，沿用已核实的控制器，不再做第二次冷启动。
  expect(actions().slice(3)).toEqual(['start'])
  expect(calls[3]!.input).toMatchObject({ ...rebuilt, controlId: 'control-1', focus: '运行程序' })
  expect(get('canvas-name').matches(':disabled')).toBe(true)
  await click('canvas-view')
  await click('canvas-stop')
  expect(calls.at(-1)!.input).toMatchObject({ ...rebuilt, action: 'stop', controlId: 'control-1' })
  expect(get('canvas-state').textContent).toContain('已停止')

  // 模拟检查已提交但尚未返回时切换会话。旧加载回执不能触发 start。
  settings.scope = 'session-b'
  await draw()
  expect(await code()).toBe('policy(3,0,0,0)')
  let release!: () => void
  settings.pauseLoad = new Promise<void>(resolve => { release = resolve })
  await click('canvas-run')
  expect(actions().at(-1)).toBe('load')
  settings.scope = 'session-c'
  await draw()
  await act(async () => { release(); await settings.pauseLoad })
  expect(actions().slice(4)).toEqual(['stop', 'load'])
  expect(get('canvas-run').matches(':disabled')).toBe(false)
  expect(host.querySelector('[data-testid="canvas-view"]')).toBeNull()
})

const generated = 'policy(0.8,0,0,0)\npolicy(1,0.16,0,0)\npolicy(1,0,0,0)'
const receipt = { lastProgram: generated, route: 'fixture/session-model', step: 3 }

composerTest('生成 S0 仅替换草稿，撤销与重做各一次，确认仿真才运行生成代码', async ({
  settings, draw, click, get, change, code, host, calls, actions, act, rebuilt, identity,
}) => {
  settings.manual = true
  await draw()
  expect(host.querySelector('[data-testid="canvas-draft"]')).toBeNull()
  await draw('s2')
  await change('canvas-source', 'session')
  await change('canvas-focus', '先左转，再站稳')
  await draw()
  expect(get('canvas-model-note').textContent).toContain('可能计费')
  expect(get('canvas-model-note').textContent).toContain('只更新草稿')
  await change('canvas-focus-command', '停止')
  expect(get('canvas-draft').matches(':disabled')).toBe(true)
  await change('canvas-focus-command', '走一秒再站稳')
  expect(calls).toHaveLength(0)
  settings.draft = async () => receipt
  await click('canvas-draft')
  expect(actions()).toEqual(['draft'])
  expect(calls[0]!.input).toMatchObject({
    ...rebuilt, focus: '走一秒再站稳', profile: { planner: 'session', policy: identity },
  })
  expect(get('canvas-code').querySelector('pre')?.textContent).toBe(generated)
  expect(get('canvas-state').textContent).toContain('尚未执行')
  expect(get('canvas-state').textContent).toContain(receipt.route)
  expect((get('canvas-focus-command') as HTMLInputElement).value).toBe('')
  expect(get('canvas-draft').matches(':disabled')).toBe(true)
  const history = (label: string) => act(async () => {
    Array.from(host.querySelectorAll<HTMLButtonElement>('nav button')).find(b => b.textContent === label)!.click()
  })
  await click('canvas-more')
  await history('撤销')
  expect(await code()).toBe('policy(3,0,0,0)')
  expect(get('canvas-focus-command').getAttribute('placeholder')).toBe('先左转，再站稳')
  expect(get('canvas-state').textContent).not.toContain(receipt.route)
  await history('重做')
  expect(await code()).toBe(generated)
  expect(actions()).toEqual(['draft'])
  await click('canvas-run')
  expect(actions()).toEqual(['draft', 'load', 'start'])
  expect(calls[1]!.input).toMatchObject({ ...rebuilt, profile: { planner: 'session', program: generated, policy: identity } })
  expect(calls[2]!.input).toMatchObject({ ...rebuilt, focus: '运行程序', controlId: 'control-1' })
  expect(host.querySelector('[data-testid="canvas-draft"]')).toBeNull()
  await click('canvas-stop')
})

composerTest('生成失败、策略切换或目标世界失效时不覆盖原有程序与输入', async ({
  settings, draw, change, click, code, get, act, actions, calls, rebuilt,
}) => {
  settings.manual = true
  await draw('s2')
  await change('canvas-source', 'session')
  await change('canvas-focus', '')
  await draw()
  expect(get('canvas-draft').matches(':disabled')).toBe(true)
  await change('canvas-focus-command', '左转一点')
  settings.readOnly = true
  await draw()
  await click('canvas-draft')
  expect(actions()).toEqual([])
  settings.readOnly = false
  await draw()
  const prior = await code()
  for (const invalid of [null, { ...receipt, lastProgram: 'home()', step: 1 }, { ...receipt, step: 1 }]) {
    settings.draft = async () => invalid
    await click('canvas-draft')
    expect(get('canvas-state').getAttribute('role')).toBe('alert')
    expect(await code()).toBe(prior)
  }
  settings.draft = async () => { throw Error('DIRECT_MODEL_CHANGED') }
  await click('canvas-draft')
  expect(get('canvas-state').textContent).toContain('DIRECT_MODEL_CHANGED')
  for (const cause of ['binding', 'target']) {
    let resolve!: (result: typeof receipt) => void
    settings.draft = () => new Promise<typeof receipt>(r => { resolve = r })
    await click('canvas-draft')
    expect(get('canvas-draft').matches(':disabled')).toBe(true)
    expect(get('canvas-run').matches(':disabled')).toBe(true)
    if (cause === 'binding') settings.robots[0]!.policy = { ...settings.robots[0]!.policy, revision: 'v2' }
    else settings.target = { ...rebuilt, expectedGeneration: 3 }
    await draw()
    await act(async () => { resolve(receipt) })
    expect(get('canvas-draft').matches(':disabled')).toBe(false)
    expect(await code()).toBe(prior)
    expect((get('canvas-focus-command') as HTMLInputElement).value).toBe('左转一点')
  }
  expect(calls).toHaveLength(6)
  expect(actions().every(a => a === 'draft')).toBe(true)
})

composerTest('使用会话相机时只修改所选机器人，保留另一条链的 S2 目标和上游连线', async ({
  settings, draw, click, get, act, host, calls, actions, instance,
}) => {
  const { g1Canvas } = await import('../../robot-workflows/src/g1-templates.ts')
  const canvas = g1Canvas('g1-stand', instance.entityId)
  canvas.nodes.find(n=>n.kind==='s2')!.config = { source: 'session', focus: '向前走一秒' }
  const second = { ...instance, entityId: 'g1-2', name: '第二台' }
  settings.robots.push(second)
  canvas.nodes.push(
    { id: 'vla', kind: 'vla', label: '相机', config: { source: 'session', camera: 'front' }, x: -144, y: 40 },
    { id: 's0-b', kind: 's0', label: '动作 B', config: { program: 'policy(2,0,0,0)' }, x: 300, y: 406 },
    { id: 'robot-b', kind: 'robot', label: second.name, config: { entityId: second.entityId }, x: 570, y: 406 },
  )
  canvas.edges.push({ id: 'camera', from: 'vla', to: 's2' }, { id: 'second', from: 's2', to: 's0-b' },
    { id: 'weight', from: 'policy', to: 's0-b' }, { id: 'other', from: 's0-b', to: 'robot-b' })
  settings.manual = true
  settings.draft = async () => receipt
  await draw()
  await click('canvas-more')
  await act(async () => {
    const input = host.querySelector<HTMLInputElement>('nav input[type=file]')!
    Object.defineProperty(input, 'files', { value: [{ size: 1024, text: async () => JSON.stringify(canvas) }] })
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(get('canvas-model-note').textContent).toContain('相机画面')
  await click('canvas-draft')
  expect(actions()).toEqual(['vision', 'draft'])
  expect(calls.at(-1)!.input).toMatchObject({ entityId: instance.entityId, focus: '向前走一秒', profile: { vision: { camera: 'front' } } })
  expect(Array.from(get('canvas-code').querySelectorAll('pre')).map(n=>n.textContent)).toEqual([generated, 'policy(2,0,0,0)'])
  await draw('s2')
  expect((get('canvas-focus') as HTMLTextAreaElement).value).toBe('')
  await draw('s0')
  expect((get('canvas-program') as HTMLTextAreaElement).value).toBe(generated)
  await draw()
  await act(async () => { Simulate.change(host.querySelector('footer select')!, { target: { value: 'robot-b' } }) })
  expect(get('canvas-state').textContent).not.toContain(receipt.route)
  expect(get('canvas-focus-command').getAttribute('placeholder')).toBe('向前走一秒')
  expect(get('canvas-model-note').textContent).toContain('相机画面')
  expect(get('canvas-draft').matches(':disabled')).toBe(false)
  await draw('s0')
  expect((get('canvas-program') as HTMLTextAreaElement).value).toBe('policy(2,0,0,0)')
})

test('S1 插入、前移与删除按链处理，多机器人未选择时不猜执行对象', async () => {
  const { addAndWire, arrangeCanvas } = await import('../src/control-composer.tsx')
  const { newSkill, withoutNode } = await import('../src/control-canvas-skills.ts')
  const { compileCanvas } = await import('../../robot-workflows/src/canvas-compiler.ts')
  const { g1Canvas } = await import('../../robot-workflows/src/g1-templates.ts')
  const { parseCanvasDocument, serializeCanvasDocument } = await import('../src/control-canvas-document.ts')
  const source = g1Canvas('g1-stand', 'bot-a')
  const tr = (zh: string) => zh
  const first = newSkill('forward', 400, 300, tr), last = newSkill('turn', 0, 100, tr)
  const one = addAndWire(source, first)
  const two = addAndWire(one, last)
  const middle = newSkill('sidestep', 300, 400, tr)
  const inserted = addAndWire(two, middle, first.id)
  const result = compileCanvas(inserted)
  expect(result.issues).toEqual([])
  expect(result.lanes[0]?.s1.map(n => n.id)).toEqual([first.id, middle.id, last.id])
  expect(result.lanes[0]?.steps).toBe(10)
  expect(result.lanes[0]?.program).toMatch(/0\.2,0,0\)[\s\S]+0\.16,0\)[\s\S]+0\.25\)[\s\S]+policy\(3,0,0,0\)$/)
  expect(compileCanvas(parseCanvasDocument(serializeCanvasDocument(arrangeCanvas(inserted)))).lanes[0]?.program).toBe(result.lanes[0]?.program)
  expect(compileCanvas(withoutNode(inserted, middle.id))).toEqual(compileCanvas(two))
  expect(compileCanvas(withoutNode(one, first.id))).toEqual(compileCanvas(source))
  const second = g1Canvas('g1-stand', 'bot-b')
  second.nodes = second.nodes.map(n => ({ ...n, id: 'b-' + n.id }))
  second.edges = second.edges.map(e => ({ id: 'b-' + e.id, from: 'b-' + e.from, to: 'b-' + e.to }))
  const combined = { ...source, nodes: [...source.nodes, ...second.nodes], edges: [...source.edges, ...second.edges] }
  expect(addAndWire(combined, first).edges).toEqual(combined.edges)
  const assigned = compileCanvas(addAndWire(combined, first, 'b-robot'))
  expect(assigned.issues).toEqual([])
  expect(assigned.lanes.map(l => [l.robot.config.entityId, l.s1.length])).toEqual([['bot-a', 0], ['bot-b', 1]])
  expect(source.nodes).toHaveLength(4)
  expect(source.edges).toHaveLength(3)
})

composerTest('独立 S1 入口接入，拖入第二技能，按线序编译；撤销、重做、确认执行不会重放旧 S2 目标', async ({
  settings, draw, click, get, change, code, host, calls, actions, act,
}) => {
  settings.manual = true
  await draw('s2')
  await change('canvas-source', 'session')
  await change('canvas-focus', '曾经提出的前行目标')
  await draw('s1')
  expect(get('robot-s1-page').contains(get('canvas-skill'))).toBe(true)
  await change('canvas-skill', 'forward')
  await change('canvas-label', '甲技能')
  await click('layer-to-canvas')
  await draw()
  expect(host.querySelectorAll('[data-node-kind=s1]')).toHaveLength(1)
  expect(host.querySelector('[data-testid=canvas-draft]')).toBeNull()
  expect(get('canvas-skill-note').textContent).toContain('不再使用旧模型目标')
  const prior = await code()
  expect(prior).toBe('policy(0.8,0,0,0)\npolicy(2,0.2,0,0)\npolicy(1,0,0,0)\npolicy(3,0,0,0)')
  const drop = async (config: Record<string, unknown>) => act(async () => {
    const event = new window.MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 380, clientY: 180 })
    Object.defineProperty(event, 'dataTransfer', { value: { getData: () => JSON.stringify({ kind: 's1', config }) } })
    host.querySelector('[data-node=s0]')!.dispatchEvent(event)
  })
  await drop({ preset: 'turn', program: 'policy(9,1,1,1)' })
  await drop({ preset: 'unknown' })
  expect(host.querySelectorAll('[data-node-kind=s1]')).toHaveLength(1)
  await drop({ preset: 'turn' })
  expect(host.querySelectorAll('[data-node-kind=s1]')).toHaveLength(2)
  const after = await code()
  expect(after).toBe(prior!.replace('policy(3,0,0,0)', 'policy(0.8,0,0,0)\npolicy(2,0,0,0.25)\npolicy(1,0,0,0)\npolicy(3,0,0,0)'))
  expect(get('canvas-skill-sequence').textContent).toContain('甲技能')
  expect(get('canvas-skill-sequence').textContent).toContain('左转')
  await act(async () => {
    get('control-canvas').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))
  })
  expect(await code()).toBe(prior)
  await act(async () => {
    get('control-canvas').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }))
  })
  expect(await code()).toBe(after)
  await draw('s1')
  const items = (get('canvas-skill-picker') as HTMLSelectElement).options
  expect(items).toHaveLength(2)
  await change('canvas-skill-picker', items[0]!.value)
  expect((get('canvas-label') as HTMLInputElement).value).toBe('甲技能')
  expect((get('canvas-skill-earlier') as HTMLButtonElement).disabled).toBe(true)
  await click('canvas-skill-later')
  expect((get('canvas-skill-picker') as HTMLSelectElement).options[1]!.textContent).toContain('甲技能')
  expect((get('canvas-skill-later') as HTMLButtonElement).disabled).toBe(true)
  await click('canvas-skill-earlier')
  await draw()
  expect(await code()).toBe(after)
  expect(actions()).toEqual([])
  await click('canvas-run')
  expect(actions()).toEqual(['load', 'start'])
  expect(calls[0]!.input.profile).toMatchObject({ planner: 'session', supervisor: { preset: 'feedback' }, program: after })
  expect(calls[1]!.input.focus).toBe('运行程序')
  await click('canvas-stop')
  expect(actions()).toEqual(['load', 'start', 'stop'])
})

composerTest('会话生成 S1 只创建草稿，可重排并一次撤销，不重复保留末端动作', async ({
  settings, draw, change, click, code, host, get, act, actions,
}) => {
  settings.manual=true
  settings.draft=async()=>receipt
  await draw('s2')
  await change('canvas-source','session')
  expect((get('canvas-focus') as HTMLTextAreaElement).value).toBe('')
  await draw()
  expect(get('canvas-plan-run').matches(':disabled')).toBe(true)
  await draw('s2')
  await change('canvas-focus','前进后站稳')
  await draw()
  await click('canvas-draft-s1')
  expect(actions()).toEqual(['draft'])
  expect(await code()).toBe(generated)
  expect(host.querySelectorAll('[data-node-kind=s1]')).toHaveLength(2)
  expect(host.querySelector('[data-testid=canvas-draft]')).toBeNull()
  expect(get('canvas-draft-s1').textContent).toContain('重新编排')
  expect(get('canvas-plan-run').matches(':disabled')).toBe(true)
  await draw('s0')
  expect((get('canvas-program') as HTMLTextAreaElement).value).toBe('policy(1,0,0,0)')
  await draw('s2')
  expect((get('canvas-focus') as HTMLTextAreaElement).value).toBe('')
  await draw()
  const turn='policy(0.8,0,0,0)\npolicy(1,0,0,0.2)\npolicy(1,0,0,0)'
  settings.draft=async()=>({...receipt,lastProgram:turn})
  await change('canvas-focus-command','原地左转')
  await click('canvas-draft-s1')
  expect(actions()).toEqual(['draft','draft'])
  expect(await code()).toBe(turn)
  expect(host.querySelectorAll('[data-node-kind=s1]')).toHaveLength(2)
  await act(async()=>{get('control-canvas').dispatchEvent(new window.KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true}))})
  expect(await code()).toBe(generated)
})

composerTest('生成并仿真明确启动一次，S1 跟随保留相机、颜色、节拍，拒绝重放原目标', async ({
  settings, draw, change, click, code, host, get, act, actions, calls, rebuilt,
}) => {
  settings.manual=true
  settings.draft=async()=>receipt
  await draw('s2')
  await change('canvas-source','session')
  await change('canvas-focus','前进后站稳')
  await click('canvas-live')
  await change('canvas-live-camera','front')
  await change('canvas-live-color','green')
  await change('canvas-live-area','0.16')
  await change('canvas-live-interval','4')
  const live={camera:'front',color:'green',targetArea:.16,interval:4}
  await draw()
  expect(get('canvas-live-note').textContent).toContain('front')
  expect(actions()).toEqual([])
  await click('canvas-plan-run')
  expect(actions()).toEqual(['draft','load','start'])
  expect(calls[0]?.input).toMatchObject({...rebuilt,focus:'前进后站稳',profile:{live}})
  expect(calls[1]?.input).toMatchObject({...rebuilt,profile:{live,program:generated,supervisor:{focus:''}}})
  expect(calls[2]?.input).toMatchObject({...rebuilt,focus:'运行程序'})
  expect(host.querySelectorAll('[data-node-kind=s1]')).toHaveLength(2)
  expect(get('canvas-live-note').textContent).toContain('运行中')
  await click('canvas-stop')
  expect(actions()).toEqual(['draft','load','start','stop'])
  expect(await code()).toBe(generated)
  await act(async()=>{get('control-canvas').dispatchEvent(new window.KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true}))})
  expect(await code()).toBe('policy(3,0,0,0)')
})

composerTest('生成时取消、策略改变、世界或目标切换均不启动机器人；加载时取消不执行', async ({
  settings, draw, change, click, code, get, act, actions, rebuilt,
}) => {
  settings.manual=true
  await draw('s2')
  await change('canvas-source','session')
  await change('canvas-focus','前进')
  await draw()
  const old=await code()
  for(const why of ['cancel','policy','world']){
    let resolve!: (v:typeof receipt)=>void
    settings.draft=()=>new Promise(r=>{resolve=r})
    await click('canvas-plan-run')
    if(why==='cancel')await click('canvas-stop')
    else if(why==='policy')settings.robots[0]!.policy={...settings.robots[0]!.policy,revision:'v9'}
    else settings.target={...rebuilt,expectedGeneration:4}
    await draw()
    await act(async()=>{resolve(receipt)})
    expect(actions().every(a=>a==='draft')).toBe(true)
    expect(await code()).toBe(old)
  }
  settings.draft=async()=>receipt
  let load!:()=>void
  settings.pauseLoad=new Promise<void>(r=>{load=r})
  await click('canvas-plan-run')
  expect(actions().at(-1)).toBe('load')
  await click('canvas-stop')
  await act(async()=>{load();await settings.pauseLoad})
  expect(actions()).not.toContain('start')
  expect(await code()).toBe(old)
})

composerTest('开放词汇同一配置复用绑定，运行中改令优先，停止后可再次启动，改词须重新加载', async ({
  settings, draw, change, click, get, act, actions, calls,
}) => {
  settings.manual=true
  await draw('s2')
  await click('canvas-live')
  await change('canvas-live-mode','query')
  await draw()
  expect(get('canvas-run').matches(':disabled')).toBe(true)
  await draw('s2')
  await change('canvas-live-query','  水瓶  ')
  await draw()
  expect(get('canvas-live-note').textContent).toContain('本机视觉服务')
  expect(get('canvas-live-note').textContent).not.toContain('红色')
  await click('canvas-check')
  expect(get('canvas-binding-ready').textContent).toContain('同配置可复用')
  expect(calls[0]!.input.profile).toMatchObject({live:{query:'水瓶',camera:'@body'}})
  await change('canvas-focus-command','前进一秒')
  await click('canvas-run')
  expect(calls[1]!.input).toMatchObject({action:'start',controlId:'control-1',focus:'前进一秒'})
  expect(get('canvas-intent-source').textContent).toContain('会话模型')
  expect(get('canvas-s2-pending').textContent).toContain('当前仍在执行')
  expect(get('canvas-s2-pending').textContent).toContain('policy(1,0.2,0,0)')
  expect(get('canvas-live-note').textContent).toContain('换跟随目标请先停止')
  await change('canvas-focus-command','立即改为左转一秒')
  const enter = (init: KeyboardEventInit) => act(async()=>{
    get('canvas-focus-command').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Enter',bubbles:true,...init}))
  })
  await enter({isComposing:true})
  await enter({repeat:true})
  expect(actions()).toEqual(['load','start'])
  await enter({})
  expect(calls[2]!.input).toMatchObject({action:'steer',controlId:'control-1',focus:'立即改为左转一秒'})
  expect(get('canvas-intent-source').textContent).toContain('本地行走解析')
  expect(get('canvas-redirect-latency').textContent).toContain('25.2 ms')
  expect(get('canvas-redirect-latency').textContent).toContain('不含物理响应')
  await change('canvas-focus-command','停止')
  await enter({})
  await click('canvas-run')
  expect(actions()).toEqual(['load','start','steer','stop','start'])
  expect(calls[4]!.input).toMatchObject({controlId:'control-1',focus:'运行程序'})
  await click('canvas-stop')
  await draw('s2')
  await change('canvas-live-query','椅子')
  await draw()
  await click('canvas-run')
  expect(actions().slice(-2)).toEqual(['load','start'])
  expect(calls.at(-1)!.input.controlId).toBe('control-2')
  await click('canvas-stop')
})

composerTest('开放词汇编排可撤销，恢复后不保留被替换的目标词', async ({
  settings, draw, change, click, get, act, actions, calls, code,
}) => {
  settings.manual=true
  settings.draft=async()=>receipt
  await draw('s2')
  await change('canvas-source','session')
  await change('canvas-focus','先前进再站稳')
  await click('canvas-live')
  await change('canvas-live-mode','query')
  await change('canvas-live-query','椅子')
  await change('canvas-live-query','办公椅')
  await draw()
  const undo=()=>act(async()=>{get('control-canvas').dispatchEvent(new window.KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true}))})
  await undo()
  expect(get('canvas-live-note').textContent).toContain('椅子')
  expect(get('canvas-live-note').textContent).not.toContain('办公椅')
  await click('canvas-draft-s1')
  expect(actions()).toEqual(['draft'])
  expect(calls[0]!.input.profile).toMatchObject({live:{query:'椅子'}})
  expect(await code()).toBe(generated)
  await undo()
  expect(await code()).toBe('policy(3,0,0,0)')
  expect(get('canvas-live-note').textContent).toContain('椅子')
})

composerTest('已完成时复用同一实例，拒绝代次不符的改令回执，保留用户输入可停止', async ({
  settings, draw, change, click, get, actions, calls,
}) => {
  settings.manual=true
  settings.finishOnStart=true
  await draw()
  await click('canvas-run')
  expect(get('canvas-state').textContent).toContain('程序结束')
  settings.finishOnStart=false
  await click('canvas-run')
  expect(actions()).toEqual(['load','start','start'])
  expect(calls.at(-1)!.input.controlId).toBe('control-1')
  settings.staleSteer=true
  await change('canvas-focus-command','右转一秒')
  await click('canvas-run')
  expect(get('canvas-state').textContent).toContain('控制绑定已变化')
  expect((get('canvas-focus-command') as HTMLInputElement).value).toBe('右转一秒')
  await click('canvas-stop')
  expect(calls.at(-1)!.input).toMatchObject({controlId:'control-1',expectedGeneration:2})
  await click('canvas-run')
  expect(actions().slice(-2)).toEqual(['load','start'])
  await click('canvas-stop')
})

test('任务预算须明确启用会话模式，验证上下限，事件按控制器和序号隔离而非拼接重复快照', async () => {
  const { appendEvents, initialMission, missionBudget }=await import('../src/control-mission.tsx')
  const draft=initialMission()
  expect(missionBudget(draft)).toBeUndefined()
  expect(()=>missionBudget({...draft,auto:true})).toThrow()
  const active={...draft,source:'session' as const,auto:true}
  for(const [rounds,seconds] of [[1,1],[256,1800]])
    expect(missionBudget({...active,rounds:String(rounds),seconds:String(seconds)})).toEqual({maxRounds:rounds,maxSeconds:seconds})
  for(const [rounds,seconds] of [[0,10],[1,0],[1.2,100],[10,1.5],[257,30],[8,1801]])
    expect(()=>missionBudget({...active,rounds:String(rounds),seconds:String(seconds)})).toThrow()
  const snapshot=(id:string,values:number[])=>({controlId:id,owner:'human',intent:1,focus:'前进一秒',events:values.map(seq=>({
    seq,intent:1,round:1,at:1700000000000+seq,kind:seq===1?'goal':'act',layer:seq===1?'human':'S0',text:'投影'+seq,
  }))} as DirectStatus)
  const first=appendEvents(undefined,snapshot('A',[1,2,3]))
  const next=appendEvents(first,snapshot('A',[2,3,4,4,5]))
  expect(next?.items.map(e=>e.seq)).toEqual([1,2,3,4,5])
  expect(next?.goals[1]).toBe('前进一秒')
  expect(next?.items[0]!.text).toBe('投影1')
  expect(appendEvents(next,snapshot('A',[1,2]))).toBe(next)
  expect(appendEvents(next,snapshot('B',[2]))?.items.map(e=>e.seq)).toEqual([2])
  const bounded=appendEvents(first,snapshot('A',Array.from({length:1100},(_,i)=>i+4)))
  expect(bounded?.items.length).toBe(1024)
  expect(bounded?.goals[1]).toBeUndefined()
  expect(appendEvents(bounded)).toBeUndefined()
})

composerTest('任务对话显式授权自主循环，分栏显示真实公开事件，场景切换不保留旧目标', async ({
  settings,draw,click,change,get,calls,opened,actions,
})=>{
  settings.manual=true
  await draw()
  await click('canvas-mission')
  expect(opened.at(-1)).toBe('mission')
  await draw('mission')
  expect(get('mission-auto').matches(':disabled')).toBe(true)
  expect(get('mission-run').matches(':disabled')).toBe(true)
  const goal='先前进 1 秒，\n然后向左转 1 秒'
  await change('mission-goal',goal)
  await change('mission-source','session')
  expect((get('mission-camera') as HTMLInputElement).checked).toBe(false)
  await click('mission-camera')
  await click('mission-auto')
  await change('mission-rounds','257')
  expect(get('mission-state').getAttribute('role')).toBe('alert')
  expect(get('mission-run').matches(':disabled')).toBe(true)
  await change('mission-rounds','25')
  await change('mission-seconds','180')
  await click('mission-canvas')
  expect(opened.at(-1)).toBe('canvas')
  await draw()
  await draw('mission')
  expect((get('mission-goal') as HTMLTextAreaElement).value).toBe(goal)
  await click('mission-check')
  expect(actions()).toEqual(['load'])
  expect(calls[0]!.input.profile).toMatchObject({planner:'session',vision:{camera:'@body'},mission:{maxRounds:25,maxSeconds:180}})
  await click('mission-run')
  expect(actions()).toEqual(['load','start'])
  expect(calls[1]!.input.focus).toBe(goal)
  expect(get('mission-dialog').textContent).toContain(goal)
  expect(get('mission-dialog').textContent).toContain('已核对下一段')
  expect(get('mission-dialog').textContent).not.toContain('视觉采样')
  expect(get('mission-events').textContent).not.toContain(goal)
  for(const layer of ['S2','S1','S0','WAM','VLA'])
    expect(get('mission-events').querySelector('[data-layer="'+layer+'"]')).toBeTruthy()
  expect(get('mission-source').matches(':disabled')).toBe(true)
  await click('mission-close')
  await click('mission-restore')
  expect(opened.at(-1)).toBe('mission')
  await click('mission-edit')
  expect((get('mission-goal') as HTMLTextAreaElement).value).toBe(goal)
  await change('mission-goal','立即改成后退一秒')
  await click('mission-run')
  expect(actions().at(-1)).toBe('steer')
  expect(get('mission-dialog').textContent).toContain('立即改成后退一秒')
  expect(get('mission-dialog').textContent).toContain(goal)
  await click('mission-stop')
  expect(actions().at(-1)).toBe('stop')
  expect(get('mission-state').textContent).toContain('已停止')
  settings.scope='mission-other-session'
  await draw('mission')
  expect(get('mission-events').textContent).not.toContain('视觉采样')
  expect((get('mission-goal') as HTMLTextAreaElement).value).toBe('')
  expect((get('mission-source') as HTMLSelectElement).value).toBe('canvas')
})

composerTest('画布内置方案无自动循环也能在任务对话改令和停止，取消加载不补发', async ({
  settings,draw,click,change,get,calls,actions,act,
})=>{
  settings.manual=true
  await draw('mission')
  expect(get('mission-state').textContent).not.toContain('3 s')
  let resume!:()=>void
  settings.pauseLoad=new Promise<void>(resolve=>{resume=resolve})
  await change('mission-goal','前进一秒')
  await click('mission-run')
  expect(get('mission-stop').matches(':disabled')).toBe(false)
  await click('mission-stop')
  await act(async()=>{resume();await settings.pauseLoad})
  expect(actions()).toEqual(['load'])
  settings.pauseLoad=undefined
  await click('mission-run')
  expect((calls[1]!.input.profile as ControlProfile).mission).toBeUndefined()
  expect((calls[1]!.input.profile as ControlProfile).planner).toBe('local')
  await draw()
  await draw('mission')
  expect(get('mission-events').textContent).toContain('视觉采样')
  await change('mission-goal','右转一秒')
  await click('mission-run')
  await click('mission-stop')
  expect(actions()).toEqual(['load','load','start','steer','stop'])
})
