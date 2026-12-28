/** 画布只保存编辑意图和布局。世界代次、权限、权重与作业由运行时重新核对。 */
export const CANVAS_KINDS = ['robot', 'vla', 'wam', 's2', 's1', 's0', 'policy'] as const
export type CanvasKind = typeof CANVAS_KINDS[number]
export type CanvasSource = 'builtin' | 'session' | 'bound' | 'github' | 'custom'
export type CanvasCommand = { seconds: number; vx: number; vy: number; yaw: number }
export interface CanvasConfig {
  source?: CanvasSource
  entityId?: string
  robot?: string
  focus?: string
  camera?: string
  live?: { camera: string; query?: string; color: 'red' | 'green' | 'blue'; targetArea: number; interval: number }
  /** S2 规则或 WAM 参数的受限 JSON。 */
  settings?: string
  preset?: string
  /** 手写 S0，或生成前的动作窗口。 */
  program?: string
  /** S1 的结构化技能或 S0 的动作窗口。 */
  commands?: CanvasCommand[]
  repeat?: number
}
export interface CanvasNode {
  id: string
  kind: CanvasKind
  x: number
  y: number
  label: string
  config: CanvasConfig
}
export interface CanvasEdge { id: string; from: string; to: string }
export interface ControlCanvas {
  version: 1
  name: string
  nodes: CanvasNode[]
  edges: CanvasEdge[]
}
export interface CanvasRobot { entityId: string; name: string; robot?: string }
export interface CanvasTemplate {
  id: string
  title: string
  description: string
  titleEn: string
  descriptionEn: string
  canvas: ControlCanvas
}
export type CanvasTranslate = (zh: string, en: string) => string
export interface CanvasIssue { code: string; message: string; nodeId?: string }
export interface CanvasLane {
  robot: CanvasNode
  s2?: CanvasNode
  /** S1 技能按连线顺序展开，所有窗口与 S0 共享执行预算。 */
  s1: CanvasNode[]
  s0: CanvasNode[]
  policy?: CanvasNode
  vla?: CanvasNode
  wam?: CanvasNode
  program: string
  steps: number
  durationS: number
}
export interface CanvasBuild { lanes: CanvasLane[]; issues: CanvasIssue[] }
/** 传给正式直控的有限参数。无闭包、URL、路径、凭据和任意代码。 */
export interface CanvasSupervisor {
  source: 'builtin' | 'custom' | 'github'
  preset?: string
  settings?: string
  focus: string
}
