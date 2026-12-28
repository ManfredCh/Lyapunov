/** 所有建模尺寸采用毫米，颜色为 sRGB。只交给宿主固定模板，不执行会话返回的代码。 */
export type SandSpec = {
  kind: 'plate' | 'table' | 'door' | 'box'
  width: number
  depth: number
  height: number
  color: string
  holeDiameter?: number
  holePitch?: number
}
export type SandPhase = 'idle' | 'installing' | 'drafting' | 'drafted' | 'generating' | 'done' | 'importing' | 'imported' | 'failed' | 'cancelled'
export type SandFormat = 'glb' | 'usda' | 'zip'
export type SandView = {
  installed: boolean
  phase: SandPhase
  runId?: string
  progress?: number
  detail?: string
  error?: string
  modelReady?: boolean
  route?: string
  spec?: SandSpec
  result?: { bytes: number; vertices: number; faces: number; boundsMm: number[]; formats: string[] }
  asset?: { resourceId: string; version: number }
}
export const SAND_PROMPT_LIMIT = 1200

export const sandDefaults: Record<SandSpec['kind'], SandSpec> = {
  plate: { kind: 'plate', width: 120, depth: 60, height: 6, color: '#266D86', holeDiameter: 6.6, holePitch: 88 },
  table: { kind: 'table', width: 1200, depth: 600, height: 750, color: '#AE754D' },
  door: { kind: 'door', width: 900, depth: 38, height: 1810, color: '#236D7B' },
  box: { kind: 'box', width: 400, depth: 300, height: 200, color: '#BC7540' },
}

type Dimension = Exclude<keyof SandSpec, 'color' | 'kind'>
export const sandLimits: Record<SandSpec['kind'], Partial<Record<Dimension, readonly [number, number]>>> = {
  plate: { width: [60, 220], depth: [30, 120], height: [3, 15], holeDiameter: [2, 10], holePitch: [20, 180] },
  table: { width: [300, 3000], depth: [250, 2000], height: [200, 1500] },
  door: { width: [400, 1800], depth: [20, 100], height: [800, 3500] },
  box: { width: [5, 5000], depth: [5, 5000], height: [5, 5000] },
}

export function validateSandSpec(input: unknown): SandSpec {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('请确认资产参数。')
  const s = input as SandSpec
  if (typeof s.kind !== 'string' || !Object.hasOwn(sandLimits, s.kind)) throw Error('请选择支持的资产模板。')
  const limits = sandLimits[s.kind]
  if (Object.keys(s).some(k => k !== 'kind' && k !== 'color' && !Object.hasOwn(limits, k)))
    throw Error('资产参数包含模板不支持的字段。')
  if (typeof s.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(s.color)) throw Error('请填写十六进制颜色 #RRGGBB。')
  const fields = { width: '宽度', depth: '深度', height: '高度', holePitch: '孔距', holeDiameter: '孔径' }
  for (const key of Object.keys(limits) as Dimension[]) {
    const v = s[key], [min, max] = limits[key]!
    if (!Object.hasOwn(s, key) || typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max)
      throw Error(fields[key] + '应在 ' + min + ' 至 ' + max + ' 毫米之间。')
  }
  if (s.kind === 'plate' && s.width - s.holePitch! - s.holeDiameter! < 4)
    throw Error('孔位越过安装板边界。两侧至少各留 2 毫米。')
  return { ...s }
}
