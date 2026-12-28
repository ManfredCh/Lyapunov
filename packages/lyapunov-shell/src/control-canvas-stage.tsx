import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { canConnect } from '../../robot-workflows/src/canvas-compiler.ts'
import {
  CANVAS_KINDS, type ControlCanvas, type CanvasConfig, type CanvasKind, type CanvasNode, type CanvasTranslate,
} from '../../robot-workflows/src/control-canvas.ts'
import { skillPresets, withoutNode } from './control-canvas-skills.ts'
import { stageStyle } from './control-canvas-stage-style.ts'

type Props = {
  canvas: ControlCanvas
  selectedId?: string
  onChange: (canvas: ControlCanvas) => void
  onSelect: (id?: string) => void
  onDropNode: (kind: CanvasKind, x: number, y: number, config?: CanvasConfig, targetId?: string) => void
  tr: CanvasTranslate
  readOnly: boolean
}
type Point = { x: number; y: number }
type View = Point & { scale: number }
type Gesture = {
  pointer: number
  start: Point
  view: View
  action: 'pan' | 'move' | 'wire'
  node?: CanvasNode
}
const W = 184, H = 98
const mime = 'application/x-lyapunov-control-node'
const origin = { x: 0, y: 0, scale: 1 }
const symbols: Record<CanvasKind, [string, string]> = {
  robot: ['var(--lya-accent)', 'M3 6h14v11H3zM10 6V2M7 10v2m6-2v2M1 9v5m18-5v5'],
  s0: ['#129988', 'M1 10h4l3-8 4 16 3-8h4'],
  s1: ['#327493', 'M2 4h16v4H2zM2 12h16v4H2zM6 8v4M14 8v4'],
  s2: ['#8964cf', 'M10 2l8 8-8 8-8-8zM6 10h8m-3-3 3 3-3 3'],
  policy: ['#bc8224', 'M2 5h4m4 0h8M2 15h9m4 0h3M6 3h4v4H6zM11 13h4v4h-4z'],
  vla: ['#397ddd', 'M1 10Q10-3 19 10Q10 23 1 10zM7 10a3 3 0 1 0 6 0a3 3 0 1 0-6 0'],
  wam: ['#c66187', 'M2 6l8-4 8 4v8l-8 4-8-4zM2 6l8 4 8-4M10 10v8'],
}

function fit(svg: SVGSVGElement, nodes: CanvasNode[]): View {
  if (!nodes.length || !svg.clientWidth || !svg.clientHeight) return origin
  const xs = nodes.map(n => n.x), ys = nodes.map(n => n.y)
  const left = Math.min(...xs), top = Math.min(...ys)
  const width = Math.max(...xs) + W - left, height = Math.max(...ys) + H - top
  const scale = Math.max(.05, Math.min(1, (svg.clientWidth - 56) / width, (svg.clientHeight - 100) / height))
  return { x: svg.clientWidth / 2 - (left + width / 2) * scale,
    y: (svg.clientHeight - 26) / 2 - (top + height / 2) * scale, scale }
}

function zoom(v: View, x: number, y: number, factor: number) {
  const scale = Math.min(3, Math.max(.05, v.scale * factor))
  return { x: x - (x - v.x) * scale / v.scale, y: y - (y - v.y) * scale / v.scale, scale }
}

function wire(a: CanvasNode, b: Point) {
  const x = a.x + W, y = a.y + H / 2
  // 逆向连线从节点外侧绕行，避免水平回折穿过卡片。
  if (b.x < x + 24) {
    const mid = Math.abs(y - b.y) > H + 20 ? (y + b.y) / 2 : Math.max(y, b.y) + H / 2 + 22
    return `M${x} ${y} C${x + 38} ${y} ${x + 38} ${mid} ${x} ${mid} H${b.x} C${b.x - 38} ${mid} ${b.x - 38} ${b.y} ${b.x} ${b.y}`
  }
  const mid = (x + b.x) / 2
  return `M${x} ${y} C${mid} ${y} ${mid} ${b.y} ${b.x} ${b.y}`
}

export function ControlCanvasStage({ canvas, selectedId, onChange, onSelect, onDropNode, tr, readOnly }: Props) {
  const svg = useRef<SVGSVGElement>(null)
  const gesture = useRef<Gesture | null>(null)
  const [view, setView] = useState(origin)
  const [preview, setPreview] = useState<CanvasNode>()
  const [source, setSource] = useState<string>()
  const [tip, setTip] = useState<Point>()
  const [edge, setEdge] = useState<string>()
  const [notice, setNotice] = useState('')
  const nodes = canvas.nodes.map(n => preview?.id === n.id ? preview : n)
  const index = new Map(nodes.map(n => [n.id, n]))
  const active = source && index.get(source)
  const selectedEdge = canvas.edges.find(e => e.id === edge)
  const selected = selectedId && index.get(selectedId)

  function cancel() {
    gesture.current = null
    setPreview(undefined)
    setSource(undefined)
    setTip(undefined)
    setNotice('')
  }
  function frame() {
    if (svg.current) setView(fit(svg.current, canvas.nodes))
  }
  function magnify(factor: number) {
    const el = svg.current!
    setView(v => zoom(v, el.clientWidth / 2, el.clientHeight / 2, factor))
  }

  const latestNodes = useRef(canvas.nodes)
  useLayoutEffect(() => { latestNodes.current = canvas.nodes }, [canvas.nodes])
  const topology = JSON.stringify(canvas.nodes.map(n => n.id))
  useLayoutEffect(() => {
    cancel()
    setEdge(undefined)
    frame()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (svg.current && !gesture.current) setView(fit(svg.current, latestNodes.current))
    })
    observer.observe(svg.current!)
    return () => observer.disconnect()
  }, [topology])
  useEffect(() => { cancel() }, [readOnly])
  useEffect(() => {
    const el = svg.current!
    function wheel(e: WheelEvent) {
      e.preventDefault()
      e.stopPropagation()
      if (gesture.current) return
      const rect = el.getBoundingClientRect()
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1
      setView(v => e.shiftKey || (e.deltaX && !e.ctrlKey)
        ? { ...v, x: v.x - unit * (e.deltaX || e.deltaY), y: v.y - unit * (e.shiftKey ? 0 : e.deltaY) }
        : zoom(v, e.clientX - rect.left, e.clientY - rect.top, Math.exp(-e.deltaY * unit * .002)))
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [])

  function move(n: CanvasNode, dx: number, dy: number) {
    return { ...n, x: Math.round(n.x + dx), y: Math.round(n.y + dy) }
  }
  function commit(n: CanvasNode) {
    if (!readOnly) onChange({ ...canvas, nodes: canvas.nodes.map(old => old.id === n.id ? { ...old, x: n.x, y: n.y } : old) })
  }
  function remove(id?: string, line?: string) {
    if (readOnly || (!id && !line)) return
    cancel()
    onChange(withoutNode(canvas, id, line))
    setEdge(undefined)
    onSelect()
    svg.current?.focus()
  }
  function connect(to: string, from = source) {
    if (readOnly) return
    cancel()
    if (!from) return setNotice(tr('请先选择输出端', 'Select an output first'))
    if (!canConnect(canvas, from, to)) return setNotice(tr('无法连接，请检查流向、重复连线和已有输入', 'Check direction, duplicate links and occupied inputs'))
    onChange({ ...canvas, edges: [...canvas.edges, { id: 'edge-' + crypto.getRandomValues(new Uint32Array(4)).join('-'), from, to }] })
    onSelect(to)
  }
  function begin(e: PointerEvent, action: Gesture['action'], node?: CanvasNode) {
    e.stopPropagation()
    if (gesture.current || e.button !== 0) return
    cancel()
    setEdge(undefined)
    onSelect(node?.id)
    if (readOnly && action !== 'pan') return
    if (action === 'wire') setSource(node?.id)
    svg.current!.setPointerCapture(e.pointerId)
    gesture.current = { pointer: e.pointerId, start: { x: e.clientX, y: e.clientY }, view, action, node }
  }
  function track(e: PointerEvent<SVGSVGElement>, end: boolean) {
    const g = gesture.current
    if (!g || g.pointer !== e.pointerId) return
    if (end) gesture.current = null
    const dx = e.clientX - g.start.x, dy = e.clientY - g.start.y
    if (g.action === 'pan') return setView({ ...g.view, x: g.view.x + dx, y: g.view.y + dy })
    if (!g.node || readOnly) return
    if (g.action === 'move') {
      const next = move(g.node, dx / g.view.scale, dy / g.view.scale)
      setPreview(end ? undefined : next)
      if (end && (dx || dy)) commit(next)
      return
    }
    const rect = e.currentTarget.getBoundingClientRect()
    const x = (e.clientX - rect.left - view.x) / view.scale, y = (e.clientY - rect.top - view.y) / view.scale
    if (!end) return setTip({ x, y })
    setTip(undefined)
    if (Math.hypot(dx, dy) < 4) return
    const target = nodes.findLast(n => Math.hypot(n.x - x, n.y + H / 2 - y) <= Math.max(14, 12 / view.scale))
    if (target) connect(target.id, g.node.id)
    else cancel()
  }

  function port(n: CanvasNode, input: boolean) {
    const label = n.label + ' · ' + (input ? tr('输入', 'Input') : tr('输出', 'Output'))
    const ready = input && !!active && canConnect(canvas, active.id, n.id)
    const connected = canvas.edges.some(e => (input ? e.to : e.from) === n.id)
    function activate() {
      if (readOnly) return
      if (input) connect(n.id)
      else {
        cancel()
        setSource(n.id)
        setEdge(undefined)
        onSelect(n.id)
      }
    }
    return <g className="cs-port" role="button" tabIndex={readOnly ? -1 : 0} aria-label={label}
      aria-disabled={readOnly} data-ready={ready} transform={`translate(${input ? 0 : W} ${H / 2})`}
      onPointerDown={e => { e.stopPropagation(); if (!input) begin(e, 'wire', n) }}
      onClick={e => { e.stopPropagation(); if (input || !e.detail) activate() }}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); activate() } }}>
      <title>{label}</title>
      <circle r="13" fill="transparent"/>
      <circle className="cs-ring" r="6" stroke="currentColor" strokeWidth="2" fill="var(--lya-raised)"/>
      {(connected || (!input && n.id === source)) && <circle r="3" fill="currentColor"/>}
      {ready && <circle r="10" fill="none" stroke="currentColor" strokeDasharray="3 2"/>}
    </g>
  }
  const grid = 22 * view.scale * (view.scale < .45 ? 4 : 1)
  const fitLabel = tr('适应画布', 'Fit view')
  return <div className="lya-stage" onPointerDown={e => e.stopPropagation()} onPointerMove={e => e.stopPropagation()}
    onPointerUp={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
    onDoubleClick={e => e.stopPropagation()} onKeyUp={e => e.stopPropagation()} onKeyDown={e => {
      e.stopPropagation()
      if (e.key === 'Escape') { cancel(); setEdge(undefined); onSelect(); return }
      if ((e.target as Element).closest('button') || e.ctrlKey || e.metaKey || e.altKey || gesture.current) return
      if (e.key === 'Home' || e.key === '0') frame()
      else if (e.key === '+' || e.key === '=') magnify(1.2)
      else if (e.key === '-') magnify(1 / 1.2)
      else if (e.key === 'Delete' || e.key === 'Backspace') {
        const target = e.target as Element
        const line = target.closest('[data-edge]')?.getAttribute('data-edge')
        const id = target.closest('[data-node]')?.getAttribute('data-node')
        if (line) remove(undefined, line)
        else if (id) remove(id)
        else if (selectedEdge) remove(undefined, selectedEdge.id)
        else remove(selectedId)
      } else return
      e.preventDefault()
    }}
    onDragOver={e => {
      e.stopPropagation()
      if (!readOnly && e.dataTransfer.types.includes(mime)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy' }
    }}
    onDrop={e => {
      e.stopPropagation()
      e.preventDefault()
      if (readOnly) return
      const raw = e.dataTransfer.getData(mime)
      if (!raw || raw.length > 16384) return
      let payload: { kind: CanvasKind; config?: CanvasConfig }
      try { payload = JSON.parse(raw) } catch { return }
      if (!CANVAS_KINDS.includes(payload?.kind) || (payload.config !== undefined &&
        (!payload.config || typeof payload.config !== 'object' || Array.isArray(payload.config)))) return
      const config = payload.config
      if (config && Object.entries(config).some(([key, value]) => {
        if (key === 'repeat') return !Number.isFinite(value)
        if (key === 'commands') return !Array.isArray(value) || !value.every(command =>
          command && ['seconds', 'vx', 'vy', 'yaw'].every(field => Number.isFinite(command[field])))
        return !['source', 'entityId', 'robot', 'focus', 'camera', 'settings', 'preset', 'program'].includes(key) || typeof value !== 'string'
      })) return
      const rect = svg.current!.getBoundingClientRect()
      const x = Math.round((e.clientX - rect.left - view.x) / view.scale - W / 2)
      const y = Math.round((e.clientY - rect.top - view.y) / view.scale - H / 2)
      if (payload.kind === 's1') {
        // 外部拖入的内容只能选择内置预设，禁止把自带代码、动作或身份注入选中机器人。
        if (config && (Object.keys(config).some(k => k !== 'preset') || !skillPresets.some(k => k === config.preset))) return
        const target = e.target instanceof Element ? e.target.closest('[data-node]')?.getAttribute('data-node') : undefined
        onDropNode('s1', x, y, config, target ?? undefined)
      } else onDropNode(payload.kind, x, y, config)
    }}>
    <style>{stageStyle}</style>
    <svg ref={svg} width="100%" height="100%" tabIndex={0} role="group" aria-label={tr('控制画布', 'Control canvas')}
      style={{ backgroundImage: 'radial-gradient(circle,var(--lya-line-3) 1px,transparent 1.2px)',
        backgroundSize: grid + 'px ' + grid + 'px', backgroundPosition: view.x + 'px ' + view.y + 'px' }}
      onPointerDown={e => { e.currentTarget.focus(); begin(e, 'pan') }}
      onPointerMove={e => track(e, false)} onPointerUp={e => track(e, true)}
      onPointerCancel={cancel} onLostPointerCapture={e => { if (gesture.current?.pointer === e.pointerId) cancel() }}>
      <g transform={`translate(${view.x} ${view.y}) scale(${view.scale})`}>
        {canvas.edges.map(line => {
          const a = index.get(line.from), b = index.get(line.to)
          if (!a || !b) return null
          const d = wire(a, { x: b.x, y: b.y + H / 2 })
          const label = a.label + ' → ' + b.label
          function choose() { cancel(); setEdge(line.id); onSelect() }
          return <g key={line.id} className="cs-wire" data-edge={line.id} tabIndex={0} role="button"
            aria-label={label} aria-pressed={edge === line.id} fill="none"
            onPointerDown={e => { e.stopPropagation(); e.currentTarget.focus() }} onClick={choose}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose() } }}>
            <title>{label}</title>
            <path d={d} stroke="transparent" strokeWidth="14" vectorEffect="non-scaling-stroke"/>
            <path className="cs-line" d={d} stroke="currentColor" strokeWidth="1.7" vectorEffect="non-scaling-stroke"/>
            <path transform={`translate(${b.x - 9} ${b.y + H / 2})`} d="M-7-4 0 0-7 4Z" fill="currentColor"/>
          </g>
        })}
        {active && tip && <path d={wire(active, tip)} fill="none" stroke="var(--lya-accent)" strokeWidth="2" strokeDasharray="5 4" pointerEvents="none"/>}
        {nodes.map(n => {
          const [color, icon] = symbols[n.kind]
          const id = n.config.entityId
          const subtitle = (n.kind === 's0' || n.kind === 's1') && n.config.commands?.length
            ? (n.config.repeat??1)*n.config.commands.length + tr(' 段 · ', ' segments · ') +
              Number(((n.config.repeat??1)*n.config.commands.reduce((s,c)=>s+c.seconds,0)).toFixed(2))+' s'
            : n.kind==='s0'&&n.config.program ? tr('S0 程序','S0 program')
            : n.config.source==='session' ? tr('会话模型','Session model')
            : n.config.source==='custom' ? tr('自定义','Custom')
            : n.kind==='s2' ? (n.config.preset==='miniskydive'?'MiniSkydive':n.config.preset==='openskydive'?'OpenSkydive':tr('航向反馈','Heading feedback'))
            : n.kind==='wam' ? tr('运动学预测','Kinematic prediction')
            : n.config.source==='bound'?tr('读取实例绑定','Instance binding'):undefined
          const caption = n.kind === 'robot' ? (id?.startsWith('entity_')?'#'+id.slice(7,15):id) || tr('未绑定', 'Unbound')
            : canvas.edges.some(e => e.from === n.id) ? subtitle||tr('已接线', 'Connected') : tr('未接线', 'Disconnected')
          const title = n.label==='S2' ? tr('决策与反馈','Decision') : n.label==='S0'?tr('连续控制','Control'):n.label
          const kind = n.kind === 'robot' ? tr('机器人', 'Robot') : n.kind === 'policy' ? tr('策略', 'Policy') : n.kind.toUpperCase()
          return <g key={n.id} data-node={n.id} data-node-kind={n.kind} className="cs-node" transform={`translate(${n.x} ${n.y})`}
            style={{ '--kind': color } as CSSProperties} tabIndex={0} role="button" aria-label={n.label} aria-pressed={n.id === selectedId}
            onPointerDown={e => { e.currentTarget.focus(); begin(e, 'move', n) }}
            onClick={e => { if (!e.detail) { setEdge(undefined); onSelect(n.id) } }}
            onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setEdge(undefined); onSelect(n.id); return }
              if (readOnly || gesture.current || !e.key.startsWith('Arrow')) return
              e.preventDefault()
              const step = e.shiftKey ? 20 : 2
              setEdge(undefined)
              onSelect(n.id)
              commit(move(n, e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0,
                e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0))
            }}>
            <title>{n.label + ' · ' + caption + ' · ' + n.id}</title>
            <rect className="cs-card" width={W} height={H} rx="10"/>
            <rect x="1" y="1" width={W - 2} height="33" rx="9" fill="currentColor" opacity=".09"/>
            <path d={icon} transform="translate(14 7)" stroke="currentColor" strokeWidth="1.7" fill="none" strokeLinejoin="round" strokeLinecap="round"/>
            <text x="42" y="22" fill="currentColor" fontSize="12" fontWeight="650">{kind}</text>
            {selectedId === n.id && <path d="M154 17l4 4 9-9" fill="none" stroke="currentColor" strokeWidth="2"/>}
            <svg x="16" y="37" width={W - 32} height="56" overflow="hidden">
              <text className="cs-title" y="20">{title}</text>
              <text className="cs-caption" y="42">{caption}</text>
            </svg>
            {['s0', 's1', 's2', 'robot'].includes(n.kind) && port(n, true)}
            {n.kind !== 'robot' && port(n, false)}
          </g>
        })}
      </g>
    </svg>
    {!nodes.length && <div className="cs-empty">{readOnly ? tr('空画布', 'Empty canvas') : tr('从节点库拖入节点，或选择模板', 'Drag in a node or choose a template')}</div>}
    {(active || notice || readOnly) && <div className="cs-note" role="status">{readOnly ? tr('只读', 'Read only') :
      notice || tr('选择输入端接线，Esc 取消', 'Select an input · Esc to cancel')}</div>}
    <div className="cs-tools">
      <button type="button" aria-label={tr('缩小', 'Zoom out')} onClick={() => magnify(1 / 1.2)}>−</button>
      <button type="button" title={tr('恢复原始比例', 'Actual size')} onClick={() => magnify(1 / view.scale)}>{Math.round(view.scale * 100)}%</button>
      <button type="button" aria-label={tr('放大', 'Zoom in')} onClick={() => magnify(1.2)}>+</button>
      <button type="button" title={fitLabel + ' · Home'} onClick={frame}>{fitLabel}</button>
      {!readOnly && (selectedEdge || selected) && <button type="button" className="cs-remove"
        onClick={() => selectedEdge ? remove(undefined, selectedEdge.id) : remove(selectedId)}>
        {selectedEdge ? tr('断开连线', 'Disconnect') : tr('删除节点', 'Delete node')}
      </button>}
    </div>
  </div>
}
