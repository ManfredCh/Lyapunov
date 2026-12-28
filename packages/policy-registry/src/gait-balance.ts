import type { Frame } from '../../lyapunov-contracts/src/types.ts'

type Velocity = { vx: number; vy: number; yaw: number }

/**
 * 仅用于标准 G1 12 自由度策略的新行走窗口。该策略初相偏左支撑，半周期后偏右支撑。
 * 左移起步时若身体仍向右且右脚已承重，沿用当前支撑侧，避免先向反方向换重心。
 * 只选择模型的初相（单位为周期）。速度、动作时长、执行频率与物理时钟保持不变。
 */
export function lateralPhaseOffset(frame: Frame, entityId: string, headingRad: number, command: Velocity): 0 | 0.5 {
  if (command.vx !== 0 || command.yaw !== 0 || !(command.vy > 0 && command.vy <= 0.18)) return 0
  if (frame.executionMode !== 'physical-contact' || !frame.contacts?.length || !Number.isFinite(headingRad)) return 0
  const entity = frame.entities.find(e => e.entityId === entityId)
  const base = entity?.sensors?.freeBase as { linearVelocityWorldMps?: number[] } | undefined
  const v = base?.linearVelocityWorldMps
  if (!entity || !Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite)) return 0
  const [x, y, z] = entity.transform.position
  const cos = Math.cos(headingRad), sin = Math.sin(headingRad)
  const lateral = (dx: number, dy: number) => dy * cos - dx * sin
  if (lateral(v[0]!, v[1]!) >= -0.04) return 0

  // 只使用本实体本步来自下方的外部支撑，忽略自碰撞、侧撞和历史接触。
  const prefix = entityId + '/'
  let weight = 0, moment = 0
  for (const c of frame.contacts) {
    const first = c.geom1.startsWith(prefix), second = c.geom2.startsWith(prefix)
    if (first === second || c.sourceStep !== frame.stepIndex || c.persistent) continue
    const point = c.positionM, normal = c.normal
    if (!point || !normal || !point.every(Number.isFinite) || !normal.every(Number.isFinite)) continue
    const up = second ? normal[2] : -normal[2]
    if (up < 0.8 || point[2] > z - 0.5) continue
    const force = (c.forceN?.[0] ?? 0) * up
    if (!Number.isFinite(force) || force <= 0) continue
    weight += force
    moment += force * lateral(point[0] - x, point[1] - y)
  }
  return weight >= 100 && moment / weight < -0.02 ? 0.5 : 0
}
