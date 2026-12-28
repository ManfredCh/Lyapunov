/** 只在现有机器人工作流与策略注册表之间传递实例身份，不建立第二份权重或作业登记表。 */
export interface ControlBinding {
  sceneId: string
  entityId: string
  worldId: string
  expectedGeneration: number
  expectedRevision: number
}
export interface BoundSource {
  kind: 'policy' | 'vla'
  identity: { provider: string; modelId: string; revision: string }
  target: ControlBinding
}
/** 和本机检测器一致，按 Unicode 码点计数。只接受可打印文字和普通空格。 */
export function validObjectQuery(value: unknown): value is string {
  return typeof value === 'string' && value === value.trim() &&
    /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]{1,120}$/u.test(value)
}
export const objectFrameMaxAgeMs = 800

export interface VisualControl {
  /** 明确填写时只启用文字目标识别，不能回退到颜色跟踪。 */
  query?: string
  camera: string
  color: 'red' | 'green' | 'blue'
  targetArea: number
  interval: number
}
export interface ControlSequence {
  /** 控制器内部生成，限同一自主意图并逐次验证连续世界和动作。 */
  continuation?: string
  live?: VisualControl
  segments: { seconds: number; vx: number; vy: number; yaw: number }[]
  supervisor?: { source: 'builtin' | 'github' | 'custom'; preset?: string; settings?: string; focus: string }
  wam?: { source?: 'builtin' | 'custom'; preset?: string; settings?: string }
}
/** 只有已完成的物理拍可以更新工作台。进度不携带模型输出或场景图像。 */
export interface ControlProgress {
  controls: number
  stepIndex: number
  segment?: number
  visualSamples?: number
  visualHolds?: number
  predictions?: number
}
export interface ControlRunReceipt {
  segments?: number
  predictions?: number
  visualSamples?: number
  visualHolds?: number
  visualArrivals?: number
  minHeightM?: number
  maxTiltRad?: number
  runId: string
  controls: number
  termination?: string
}
export interface PolicyControl {
  warm?(agent: unknown, source: BoundSource, signal: AbortSignal): Promise<void>
  releaseWarm?(agent: unknown, source: BoundSource): void
  busy(sessionId: string, worldId: string, entityId: string): boolean
  check(agent: unknown, source: BoundSource): Promise<void>
  execute(
    agent: unknown,
    source: BoundSource,
    durationS: number,
    command: number[] | undefined,
    signal: AbortSignal,
    sequence?: ControlSequence,
    assertWritable?: () => void,
    onProgress?: (progress: ControlProgress) => void,
  ): Promise<ControlRunReceipt>
}
export interface RobotControl {
  ownsStream(id: string): boolean
  busy(sessionId: string, worldId: string, entityId: string): boolean
  read(sessionId: string, target: ControlBinding): unknown
}
declare module '@deepseek-ai/cordis' {
  interface Context {
    policyControl: PolicyControl
    robotControl: RobotControl
  }
}
