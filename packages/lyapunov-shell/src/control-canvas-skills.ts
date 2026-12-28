import { canConnect, newCanvasNode, S1_PRESETS } from '../../robot-workflows/src/canvas-compiler.ts'
import type { CanvasNode, CanvasTranslate, ControlCanvas } from '../../robot-workflows/src/control-canvas.ts'

export const editorId = () => crypto.getRandomValues(new Uint32Array(4)).join('-')
export const skillPresets = S1_PRESETS
export type SkillPreset = typeof skillPresets[number]

export function skillTitle(preset: SkillPreset, tr: CanvasTranslate) {
  return {
    stand: tr('站稳', 'Stand still'),
    forward: tr('前进', 'Walk forward'),
    turn: tr('左转', 'Turn left'),
    sidestep: tr('左移', 'Step left'),
    custom: tr('自定义技能', 'Custom skill'),
  }[preset]
}

export function newSkill(preset: SkillPreset, x: number, y: number, tr: CanvasTranslate) {
  const node = newCanvasNode('s1', x, y, { preset })
  return { ...node, label: skillTitle(preset, tr) }
}

/** 在选中技能后或当前执行链的第一个 S0 前插入，不改变 S0 的策略与 VLA 输入。 */
export function insertSkill(canvas: ControlCanvas, node: CanvasNode, preferred?: string): ControlCanvas {
  const draft = { ...canvas, nodes: [...canvas.nodes, node] }
  const { nodes, edges } = canvas
  const byId = (id?: string) => nodes.find(n => n.id === id)
  const outgoing = (n: CanvasNode) => edges.filter(e => e.from === n.id)
  const prior = (n: CanvasNode, kind: CanvasNode['kind']) =>
    byId(edges.find(e => e.to === n.id && byId(e.from)?.kind === kind)?.from)
  const selected = byId(preferred)
  const possible = nodes.filter(n => n.kind === 's0' && !prior(n, 's0'))
  const robots = nodes.filter(n => n.kind === 'robot')
  let before: CanvasNode | undefined
  let after: CanvasNode | undefined

  if (selected?.kind === 's1' || selected?.kind === 's2') {
    const links = outgoing(selected)
    if (links.length > 1) return draft
    before = selected
    after = byId(links[0]?.to)
    if (!after && possible.length === 1 && robots.length <= 1 && !prior(possible[0]!, 's1') && !prior(possible[0]!, 's2'))
      after = possible[0]
  } else {
    if (selected?.kind === 'robot') after = prior(selected, 's0')
    else if (selected?.kind === 's0') after = selected
    else if (possible.length === 1 && robots.length <= 1) after = possible[0]
    else if (possible.length > 1 || robots.length > 1) return draft
    if (after) {
      for (let i = 0; i < nodes.length; i++) {
        const prev = prior(after, 's0')
        if (!prev) break
        after = prev
      }
      before = prior(after, 's1') ?? prior(after, 's2')
    }
    if (!before) {
      const loose = nodes.filter(n => (n.kind === 's2' || n.kind === 's1') && !outgoing(n).length)
      if (loose.length === 1) before = loose[0]
    }
  }
  const next = { ...draft, edges: edges.filter(e => e.from !== before?.id || e.to !== after?.id) }
  const connect = (from: string, to: string) => {
    if (next.edges.length >= 128 || !canConnect(next, from, to)) return false
    next.edges.push({ id: 'e-' + editorId(), from, to })
    return true
  }
  if (before && !connect(before.id, node.id)) return draft
  if (after && !connect(node.id, after.id)) return draft
  return next
}

/** 删除整个技能保留原有顺序。单独删除线时由用户决定如何重接。 */
export function withoutNode(canvas: ControlCanvas, id?: string, line?: string): ControlCanvas {
  const next = { ...canvas, nodes: canvas.nodes.filter(n => n.id !== id),
    edges: canvas.edges.filter(e => e.id !== line && e.from !== id && e.to !== id) }
  if (id && canvas.nodes.some(n => n.id === id && n.kind === 's1')) {
    const input = canvas.edges.find(e => e.to === id)
    const output = canvas.edges.find(e => e.from === id)
    if (input && output && canConnect(next, input.from, output.to)) next.edges.push({ ...input, to: output.to })
  }
  return next
}

/** 交换相邻技能在控制链中的位置。节点身份、参数、所属机器人保持不变。 */
export function swapSkills(canvas: ControlCanvas, left: CanvasNode, right: CanvasNode): ControlCanvas {
  if (left.kind !== 's1' || right.kind !== 's1' ||
      !canvas.edges.some(e => e.from === left.id && e.to === right.id)) return canvas
  const swap = (id: string) => id === left.id ? right.id : id === right.id ? left.id : id
  return { ...canvas,
    nodes: canvas.nodes.map(n => {
      const other = n.id === left.id ? right : n.id === right.id ? left : undefined
      return other ? { ...n, x: other.x, y: other.y } : n
    }),
    edges: canvas.edges.map(e => ({ ...e, from: swap(e.from), to: swap(e.to) })),
  }
}
