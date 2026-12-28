import type { CanvasCommand } from './control-canvas.ts'

type Observation = {
  cycle: number
  segment: number
  requested: CanvasCommand
  command: CanvasCommand
  mode: 'hold' | 'align' | 'track' | 'arrived'
  sampled: boolean
  visible?: boolean
  /** 文字目标在 S1 独立关联并多帧确认，不能与颜色重捕累计两次。 */
  objectLock?: 'confirm' | 'locked'
}
type Skill = 'stand' | 'lost' | 'confirm' | 'align' | 'follow' | 'arrived' | 'explicit'

/**
 * S2 的事件调整只消耗当前动作窗口的预算。目标丢失改为站立，重新出现需连续两帧确认。
 * 到达后锁住本段，下一段由已批准的计划决定。人工停止和世界失效仍由原执行器处理。
 */
export class LivePlan {
  private previous = -1
  private segment = -1
  private skill?: Skill
  private revision = 0
  private lost = false
  private confirmed = false
  private arrived = false

  next(input: Observation): { command: CanvasCommand; skill: Skill; revision: number } {
    const { cycle, segment, requested, command, mode, sampled } = input
    if (!Number.isSafeInteger(cycle) || cycle !== this.previous + 1 ||
        !Number.isSafeInteger(segment) || segment < 0 || segment < this.segment || segment > this.segment + 1)
      throw Error('LIVE_PLAN_SEQUENCE')
    this.previous = cycle
    const changed = this.segment !== segment
    if (changed) {
      this.segment = segment
      this.arrived = false
    }
    const select = (skill: Skill, active = false) => {
      if (changed || skill !== this.skill) this.revision++
      this.skill = skill
      return { skill, revision: this.revision,
        command: active ? { ...command } : { seconds: requested.seconds, vx: 0, vy: 0, yaw: 0 } }
    }
    if (mode === 'hold' && !input.visible) {
      this.lost = true
      this.confirmed = false
    }
    if (requested.vx === 0 && requested.vy === 0 && requested.yaw === 0) return select('stand')
    if (this.arrived) return select('arrived')
    if (mode === 'hold') return select(input.objectLock === 'confirm' ? 'confirm' : 'lost')
    if (input.objectLock === 'locked' && input.visible && sampled) this.lost = this.confirmed = false
    if (this.lost) {
      if (!sampled) return select(this.confirmed ? 'confirm' : 'lost')
      if (!this.confirmed) {
        this.confirmed = true
        return select('confirm')
      }
      this.lost = this.confirmed = false
    }
    if (mode === 'arrived') {
      this.arrived = true
      return select('arrived')
    }
    if (mode === 'align') return select('align', true)
    if (mode !== 'track') throw Error('LIVE_PLAN_MODE')
    return select(requested.vx > 0 ? 'follow' : 'explicit', true)
  }
}
