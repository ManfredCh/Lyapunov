import { objectFrameMaxAgeMs } from '../../sim-contract/src/control-sources.ts'

export type ObjectReading = {
  stepIndex: number
  simTime: number
  sampleStartMs: number
  sampleEndMs: number
  x: number | null
  area: number
  bodyYaw?: number
}

type Feature = { bearing: number; area: number; simTime: number; start: number }
type State = 'pending' | 'expiring' | 'expired' | 'miss' | 'position' | 'area' | 'confirm' | 'locked'

/** @body 默认垂直视角 45°，4:3。估计相对方位仅用于关联，不作为运动控制量。
 * 其他机位无已知安装标定，保持图像坐标系。 */
function feature(raw: ObjectReading): Feature {
  return {
    bearing: (raw.bodyYaw ?? 0) - Math.atan(raw.x! * Math.tan(Math.PI / 8) * 4 / 3),
    area: raw.area, simTime: raw.simTime, start: raw.sampleStartMs,
  }
}

function mismatch(a: Feature, b: Feature) {
  // 基础容差吸收检测抖动与步态摆动；运动容差随两帧的物理间隔增大，有上限。
  const elapsed = Math.min(.4, Math.max(0, b.simTime - a.simTime))
  const delta = b.bearing - a.bearing
  if (Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta))) > .08 + .3 * elapsed) return 'position'
  if (Math.abs(Math.log(b.area / a.area)) > Math.log(1.5) + .7 * elapsed) return 'area'
}

/** 每条目标指令独有。身份特征只能否决改跟其他物体，不可外推或生成运动。 */
export class ObjectGate {
  private anchor?: Feature
  private candidate?: Feature
  private previousStep = -1
  private previousControlMs?: number
  private evidence = 0
  private state: State = 'pending'

  private accept(raw: ObjectReading): State {
    if (raw.x === null) {
      this.candidate = undefined
      this.evidence = Math.max(-2, this.evidence - 1)
      return 'miss'
    }
    const next = feature(raw)
    const conflict = (this.anchor && mismatch(this.anchor, next)) ||
      (this.candidate && mismatch(this.candidate, next))
    if (conflict) {
      // 未锁定时可从新候选重新确认。已有身份时禁止连续离群框自行替换目标。
      this.candidate = this.anchor ? undefined : next
      this.evidence = this.anchor ? 0 : 1
      return conflict
    }
    const consecutive = this.candidate !== undefined
    this.candidate = next
    // 只有不同采集帧才计票。初始两帧；长期明确不可见时，短暂连续误报先抵消负证据。
    this.evidence = Math.min(2, this.evidence + 1)
    if (!consecutive || this.evidence < 2) return 'confirm'
    this.anchor = next
    return 'locked'
  }

  step(raw: ObjectReading | undefined, sampled: boolean, now: number, simTime: number) {
    // 只有最新且尚未过期的一帧可供控制。缓存过期即停，不沿用位置或速度。
    const stale = raw && (now - raw.sampleStartMs >= objectFrameMaxAgeMs ||
      (simTime - raw.simTime) * 1000 >= objectFrameMaxAgeMs)
    if (!raw || stale) {
      this.state = raw ? 'expired' : 'pending'
      if (!raw || sampled) {
        this.candidate = undefined
        this.evidence = Math.min(0, this.evidence)
      }
    } else if (sampled) {
      if (raw.stepIndex <= this.previousStep) throw Error('POLICY_VISUAL_FRAME_MISMATCH')
      this.previousStep = raw.stepIndex
      // 帧间关联只看两次取景的间隔。后台识别期间前帧可已过期，此时只用它核对
      // 新帧是否仍为同一目标。否则单帧模型耗时接近半个有效期就无法连续确认。
      if (this.candidate && (raw.sampleStartMs - this.candidate.start >= objectFrameMaxAgeMs ||
          (raw.simTime - this.candidate.simTime) * 1000 >= objectFrameMaxAgeMs)) {
        this.candidate = undefined
        this.evidence = Math.min(0, this.evidence)
      }
      this.state = this.accept(raw)
    }
    // 给 S0 推理和提交预留上一控制拍实耗，最多 100ms。主动保持后须有新图才能
    // 再动。提前量不替代执行器在实际提交前对 800ms 硬上限的独立检查。
    const submitReserveMs = Math.min(100, Math.max(0, now - (this.previousControlMs ?? now)))
    this.previousControlMs = now
    if (raw && this.state === 'locked' && now - raw.sampleStartMs + submitReserveMs >= objectFrameMaxAgeMs)
      this.state = 'expiring'
    const locked = this.state === 'locked'
    return {
      locked, gate: this.state, submitReserveMs, evidence: this.evidence,
      rawX: raw?.x ?? null, rawArea: raw?.area ?? 0,
      x: locked ? raw!.x : null, area: locked ? raw!.area : 0,
    }
  }
}
