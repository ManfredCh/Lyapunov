import { useLayoutEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { skillPresets } from './control-canvas-skills.ts'
import { canConnect, compileCanvas } from '../../robot-workflows/src/canvas-compiler.ts'
import { uniqueCanvasJSON as uniqueJSON, validateSupervisor } from '../../robot-workflows/src/canvas-supervisor.ts'
import { DIRECT_MAX_STEPS } from '../../robot-workflows/src/direct-program.ts'
import type { CanvasNode, ControlCanvas } from '../../robot-workflows/src/control-canvas.ts'

const maxBytes = 256 * 1024
const maxHistory = 50

const secret = /(?:bearer\s+|(?:api[_-]?key|access[_-]?token|password|secret|authorization|credential|token)["']?\s*[:=]|-----BEGIN .*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|hf_)[\w-]{12,}|\w+:\/\/[^/\s]+@)/i
const content = z.string().refine(s => !secret.test(s) && !/\u0000|<script\b|javascript:/i.test(s))
const id = z.string().min(1).max(128).regex(/^[\p{L}\p{N}_.:-]+$/u).and(content)
const identity = z.string().max(256).refine(s => s === s.trim() && !/[\r\n]|:\/\//.test(s)).and(content)
const coordinate = z.number().min(-100000).max(100000)
const base = { id, x: coordinate, y: coordinate, label: z.string().max(256).and(content) }
const speed = z.number().min(-1).max(1)
const command = z.strictObject({ seconds: z.number().min(0.02).max(10), vx: speed, vy: speed, yaw: speed })
const supervisor = { settings: z.string().max(2048).optional(), preset: z.string().max(32).optional() }
// 在规范化前拒绝换行、制表符等控制字符，空白目标不降级成颜色跟踪。
export const liveQuery = z.string().refine(s => !/\p{Cc}/u.test(s))
  .transform(s => s.trim()).pipe(z.string().min(1).max(120).regex(/^[\p{L}\p{M}\p{N}\p{P}\p{S} ]+$/u).and(content))

export const liveConfig = z.strictObject({
  query: liveQuery.optional(),
  camera: z.string().min(1).max(128).refine(s => !/[\x00-\x1f]/.test(s)).and(identity), color: z.enum(['red', 'green', 'blue']),
  targetArea: z.number().min(.001).max(.8), interval: z.number().int().min(2).max(25),
})
const node = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('robot'), config: z.strictObject({
    entityId: identity.optional(), robot: identity.optional(),
  }) }),
  z.strictObject({ ...base, kind: z.literal('policy'), config: z.strictObject({ source: z.literal('bound').optional() }) }),
  z.strictObject({ ...base, kind: z.literal('vla'), config: z.strictObject({
    source: z.enum(['bound', 'session']).optional(), camera: identity.optional(),
  }) }),
  z.strictObject({ ...base, kind: z.literal('s2'), config: z.strictObject({
    ...supervisor, source: z.enum(['builtin', 'custom', 'github', 'session']).optional(),
    focus: z.string().max(2048).and(content).optional(), live: liveConfig.optional(),
  }) }),
  z.strictObject({ ...base, kind: z.literal('wam'), config: z.strictObject({
    ...supervisor, source: z.enum(['builtin', 'custom']).optional(),
  }) }),
  z.strictObject({ ...base, kind: z.literal('s1'), config: z.strictObject({
    preset: z.enum(skillPresets).optional(), repeat: z.number().int().min(1).max(8).optional(),
    commands: z.array(command).min(1).max(DIRECT_MAX_STEPS),
  }) }),
  z.strictObject({ ...base, kind: z.literal('s0'), config: z.strictObject({
    commands: z.array(command).max(DIRECT_MAX_STEPS).optional(), repeat: z.number().int().min(1).max(8).optional(),
    program: z.string().max(4096).and(content).optional(),
  }) }),
])
const documentSchema = z.strictObject({
  version: z.literal(1), name: z.string().max(256).and(content), nodes: z.array(node).max(64),
  edges: z.array(z.strictObject({ id, from: id, to: id })).max(128),
})

// 独立校验未连线的 S0。临时端点仅用于编译器的语法预览，不写入文档，不获取绑定。
function validateProgram(config: CanvasNode['config']) {
  const nodes = (['policy', 'vla', 's0', 'robot'] as const).map(kind => ({
    id: kind, kind, x: 0, y: 0, label: kind, config: kind === 's0' ? config : {},
  }))
  const edges = ['policy', 'vla', 's0'].map(from => ({ id: from, from, to: from === 's0' ? 'robot' : 's0' }))
  if (compileCanvas({ version: 1, name: '', nodes, edges }).issues.length)
    throw Error('S0 程序或动作参数无效，请检查指令、重复次数和时长。')
}

function validateConfig({ kind, config }: CanvasNode) {
  const { source = 'builtin', settings, preset, focus = '' } = config
  if (kind === 's1') {
    if (config.commands?.some(c => Math.abs(c.seconds * 50 - Math.round(c.seconds * 50)) > 1e-6))
      throw Error('技能时长应为 0.02 秒的整数倍。')
    validateProgram(config)
  }
  if (kind === 's0') {
    if (config.program !== undefined && config.commands !== undefined) throw Error('S0 只能选择程序或动作窗口。')
    if (config.program?.trim() || config.commands?.length) validateProgram(config)
  }
  if (kind === 'vla' && source !== 'session' && config.camera !== undefined) throw Error('请检查 VLA 机位来源。')
  if (kind !== 's2' && kind !== 'wam') return
  if (settings !== undefined) uniqueJSON(settings)
  try {
    if (kind === 'wam') validateSupervisor(undefined, { ...config, source })
    else if (source === 'session') {
      if (settings !== undefined || preset !== undefined) throw Error()
    } else if (source === 'bound') throw Error()
    else validateSupervisor({ source, settings, preset, focus })
  } catch { throw Error('请检查 S2 或 WAM 的来源、预设和参数。') }
}

export function parseCanvasDocument(text: string): ControlCanvas {
  if (typeof text !== 'string' || text.length > maxBytes || new TextEncoder().encode(text).byteLength > maxBytes)
    throw Error('画布文件不能超过 256 KiB。')
  const raw = uniqueJSON(text)
  // 先限数量，避免为大量无效条目构建逐项错误对象。
  if (raw && typeof raw === 'object') {
    if ('nodes' in raw && Array.isArray(raw.nodes) && raw.nodes.length > 64) throw Error('画布最多包含 64 个节点。')
    if ('edges' in raw && Array.isArray(raw.edges) && raw.edges.length > 128) throw Error('画布最多包含 128 条连线。')
  }
  const result = documentSchema.safeParse(raw)
  if (!result.success) throw Error('画布字段无效，请检查 ' + (result.error.issues[0]?.path.join('.') || '文档结构') + '。')
  const canvas = result.data
  const ids = new Set<string>()
  for (const { id } of [...canvas.nodes, ...canvas.edges]) {
    if (ids.has(id)) throw Error('画布标识重复。')
    ids.add(id)
  }
  for (const item of canvas.nodes) validateConfig(item)
  // 复用编辑器的连线检查，允许还没有接到机器人的节点。
  const last = canvas.edges.at(-1)
  if (last && !canConnect({ ...canvas, edges: canvas.edges.slice(0, -1) }, last.from, last.to))
    throw Error('画布连线无效，请检查端点、方向、重复输入和环路。')
  return canvas
}

export function serializeCanvasDocument(canvas: ControlCanvas): string {
  const text = JSON.stringify(canvas)
  return JSON.stringify(parseCanvasDocument(text))
}

interface History {
  scope: symbol
  key: string
  canvas: ControlCanvas
  past: ControlCanvas[]
  future: ControlCanvas[]
  checkpoint?: ControlCanvas
  error?: string
}

function edit(state: History, canvas: ControlCanvas): History {
  return { ...state, canvas, past: [...state.past.slice(1 - maxHistory), state.canvas], future: [], error: undefined }
}

export function useCanvasDocument(key: string, initial: () => ControlCanvas) {
  const start = (): History => ({ scope: Symbol(), key, canvas: initial(), past: [], future: [] })
  const [history, setHistory] = useState(start)
  // 切换作用域的这次渲染也不能把旧实例传给下游。
  const current = history.key === key ? history : start()
  if (current !== history) setHistory(current)
  const active = useRef(current.scope)
  useLayoutEffect(() => {
    active.current = current.scope
    return () => { active.current = Symbol() }
  }, [current.scope])
  const update = (apply: (h: History) => History) =>
    setHistory(h => h.scope === current.scope ? apply(h) : h)
  const storageKey = 'lyapunov.control-canvas.v1:' + key
  function save() {
    if (active.current !== current.scope) return
    try {
      localStorage.setItem(storageKey, serializeCanvasDocument(current.canvas))
      update(h => ({ ...h, checkpoint: current.canvas, error: undefined }))
    } catch {
      update(h => ({ ...h, error: '保存失败，请检查画布格式与本地存储权限或容量。' }))
    }
  }
  function restore() {
    if (active.current !== current.scope) return
    try {
      const text = localStorage.getItem(storageKey)
      if (text === null) return update(h => ({ ...h, error: '当前工作区尚未保存画布。' }))
      const canvas = parseCanvasDocument(text)
      update(h => ({ ...edit(h, canvas), checkpoint: canvas }))
    } catch {
      update(h => ({ ...h, error: '无法恢复画布，请检查本地存储和文档格式。' }))
    }
  }
  return {
    canvas: current.canvas,
    change: (next: ControlCanvas) => update(h => h.canvas === next ? h : edit(h, next)),
    undo: () => update(h => h.past.length ? {
      ...h, canvas: h.past.at(-1)!, past: h.past.slice(0, -1), future: [...h.future, h.canvas], error: undefined,
    } : h),
    redo: () => update(h => h.future.length ? {
      ...h, canvas: h.future.at(-1)!, future: h.future.slice(0, -1), past: [...h.past, h.canvas], error: undefined,
    } : h),
    canUndo: !!current.past.length, canRedo: !!current.future.length, save, restore,
    saved: current.checkpoint === current.canvas, error: current.error,
  }
}
