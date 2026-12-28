import type { Frame } from '../../lyapunov-contracts/src/types.ts'
import type { CanvasCommand } from '../../robot-workflows/src/control-canvas.ts'
import type { PreparedAdapter } from './adapter.ts'
import { IMPLEMENTED_POLICY_ADAPTERS } from './pack-contract.ts'

const g1 = IMPLEMENTED_POLICY_ADAPTERS.find(row => row.id === 'unitree-g1-12dof-v1')
const joints = ['left', 'right'].flatMap(side =>
  ['hip_pitch', 'hip_roll', 'hip_yaw', 'knee', 'ankle_pitch', 'ankle_roll'].map(j => side + '_' + j + '_joint'))

/**
 * 每次执行独立创建。只用于 MuJoCo 已匹配的标准 G1 行走序列。
 * 保留原速度、步数和策略递归输入。在前进转后退的首个支撑期给髋踝一个短时俯仰偏置。
 * 偏置随实测前向速度下降而撤销，始终经过原位置伺服和模型的原生力矩限制。
 */
export function createGaitTransition(a: PreparedAdapter) {
  if (!g1 || a.adapter !== g1.id || a.robot !== 'unitree-g1-12dof' ||
      a.sourceProvider !== 'github' || a.sourceModelId !== g1.modelId || a.sourceRevision !== g1.revision ||
      a.engine !== 'mujoco' || a.controlMode !== 'position' || a.unit !== 'rad' ||
      a.frequencyHz !== 50 || a.config.simulation_dt !== 0.002 || a.config.control_decimation !== 10 ||
      a.observations.phasePeriodS !== 0.8 || a.jointNames.length !== 12 ||
      !joints.every((name, i) => a.jointNames[i] === name)) return

  let lastSegment = -1
  let origin = 0
  let cycle = 0
  let strength = 0
  let active = false
  return (frame: Frame, entityId: string, cmd: CanvasCommand, targets: number[], segment: number, phaseOffset = 0) => {
    const first = segment !== lastSegment
    if (first) {
      if (lastSegment < 0) origin = frame.simTime
      lastSegment = segment
      cycle = strength = 0
      active = cmd.vx <= -0.18 && cmd.vx >= -0.22 && cmd.seconds >= 0.48
    }
    if (!active) return
    const entity = frame.entities.find(e => e.entityId === entityId)
    const sensors = entity?.sensors?.freeBase as { linearVelocityWorldMps?: unknown } | undefined
    const v = sensors?.linearVelocityWorldMps
    const q = entity?.transform.quaternion
    if ((phaseOffset !== 0 && phaseOffset !== 0.5) || cycle >= 23 || !(cmd.vx <= -0.18 && cmd.vx >= -0.22 && cmd.vy === 0 && Math.abs(cmd.yaw) <= 0.04) ||
        targets.length !== 12 || !targets.every(Number.isFinite) ||
        !Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite) ||
        !q || !q.every(Number.isFinite) || !Number.isFinite(frame.simTime - origin)) {
      active = false
      return
    }
    const [x, y, z, w] = q
    const heading = Math.atan2(2 * (w*z + x*y), 1 - 2 * (y*y + z*z))
    const forwardMps = Math.cos(heading)*v[0] + Math.sin(heading)*v[1]
    // 只在新段起点实测到前冲才启动。进入同向运动后不再触发第二次。
    if ((first && (forwardMps < 0.10 || forwardMps > 0.35)) ||
        1 - 2 * (x*x + y*y) < Math.cos(0.20)) {
      active = false
      return
    }
    const gain = Math.max(0, Math.min(1, (forwardMps + 0.14) / 0.20, (23 - cycle) / 5))
    strength = Math.max(strength - 0.2, Math.min(gain, strength + 0.25))
    if (strength <= 0) {
      active = false
      return
    }
    // 首段侧移可能将整段序列的策略相位挪半周期。使用相同相位，物理时钟保持不动。
    const phase = (((frame.simTime - origin) % 0.8) / 0.8 + phaseOffset) % 1
    const balance = 0.08 * Math.sin(2 * Math.PI * phase)
    const next = targets.slice()
    // 对应登记的 G1 XML 关节限位，向内取整。基准已在范围外时不扩大偏差。
    for (const j of [0, 6]) {
      const weight = strength * (1.08 + (j === 0 ? balance : -balance))
      const hip = targets[j]!, ankle = targets[j + 4]!
      if (hip >= -2.53 && hip <= 2.879) next[j] = Math.max(-2.53, hip - 0.026 * weight)
      if (ankle >= -0.872 && ankle <= 0.523) next[j+4] = Math.min(0.523, ankle + 0.14 * weight)
    }
    const offsetsRad = [0, 4, 6, 10].map(i => next[i]! - targets[i]!)
    const trace = { kind: 'g1-reverse', cycle: cycle++, forwardMps, phase, strength, offsetsRad }
    return { targets: next, trace }
  }
}
