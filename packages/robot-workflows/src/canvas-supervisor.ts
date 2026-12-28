import type { CanvasCommand, CanvasConfig, CanvasSupervisor } from './control-canvas'

interface Sample {
  /** 视觉闭环已按图像误差更新航向，旧的世界航向不可再叠加。 */
  visualYawLimit?: number
  command: CanvasCommand
  dt: number
  elapsed: number
  position: [number, number, number]
  yaw: number
  tilt: number
  segment: number
}
interface Decision {
  command: CanvasCommand
  prediction?: { x: number; y: number; yaw: number }
  stopReason?: string
}

const feedback = { speedScale: 1, maxSpeed: 1, maxYaw: 1, headingGain: 0.35 }
const kinematic = { horizonS: 0.5, maxTravelM: 0.3, maxYawRad: 0.5 }

interface Rule {
  signal: 'elapsed' | 'tilt' | 'height' | 'headingError'
  op: 'gt' | 'lt'
  value: number
  action: 'slow' | 'hold' | 'stop'
  scale?: number
}

function parseRules(input: unknown): Rule[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 8)
    throw Error('S2 rules 需要 1 到 8 条规则')
  return input.map((rule, index) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule) ||
        Object.keys(rule).some(k => !['signal', 'op', 'value', 'action', 'scale'].includes(k)) ||
        !['elapsed', 'tilt', 'height', 'headingError'].includes(rule.signal) ||
        !['gt', 'lt'].includes(rule.op) || !Number.isFinite(rule.value) ||
        !['slow', 'hold', 'stop'].includes(rule.action) ||
        (rule.scale !== undefined && (rule.action !== 'slow' || !Number.isFinite(rule.scale) ||
          rule.scale <= 0 || rule.scale >= 1)))
      throw Error('S2 自定义规则第 ' + (index + 1) + ' 项无效，请检查信号、比较条件、动作和减速比例')
    return rule
  })
}

// 先由标准解析器确认语法，再扫描原始键名。JSON.parse 自身会静默覆盖重复键。
export function uniqueCanvasJSON(text: string): unknown {
  let value: unknown
  try { value = JSON.parse(text) } catch { throw Error('画布 JSON 格式错误。') }
  const stack: Set<string>[] = []
  for (const match of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"\s*:?|[{}]/g)) {
    const token = match[0]
    if (token === '{') stack.push(new Set())
    else if (token === '}') stack.pop()
    else if (token.endsWith(':')) {
      const name = JSON.parse(token.slice(0, -1))
      const keys = stack.at(-1)!
      if (keys.has(name) || ['__proto__', 'constructor', 'prototype'].includes(name))
        throw Error('画布含重复或保留字段。')
      keys.add(name)
    }
  }
  return value
}

function readSettings(name: string, text: string | undefined): Record<string, unknown> {
  let parsed: unknown
  try {
    if (typeof text !== 'string' || text.length > 2048) throw Error()
    parsed = uniqueCanvasJSON(text)
  } catch {
    throw Error(name + ' 需要有效的 JSON 参数，最多 2048 字符')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.keys(parsed).length)
    throw Error(name + ' 需要至少一个参数')
  return parsed as Record<string, unknown>
}

function settings<T extends Record<string, number>>(
  name: string, parsed: Record<string, unknown>, defaults: T, limits: Record<keyof T, [number, number]>,
): T {
  for (const [key, value] of Object.entries(parsed)) {
    if (!Object.hasOwn(limits, key)) throw Error(name + ' 不支持参数 ' + key)
    const [min, max] = limits[key]!
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max)
      throw Error(name + ' 参数 ' + key + ' 需要 ' + min + ' 到 ' + max + ' 之间的数值')
  }
  return { ...defaults, ...parsed }
}

function configure(s2?: CanvasSupervisor, wam?: CanvasConfig) {
  let rules: Rule[] = []
  let gains = feedback
  let horizon = kinematic
  if (s2 !== undefined) {
    if (s2?.source === 'custom' && s2.preset === undefined) {
      const { rules: input, ...parameters } = readSettings('S2', s2.settings)
      if (input !== undefined) rules = parseRules(input)
      gains = settings('S2', parameters, feedback, {
        speedScale: [0, 1], maxSpeed: [0.01, 1], maxYaw: [0.01, 1], headingGain: [0, 2],
      })
    } else if (s2?.settings !== undefined || !(
      (s2?.source === 'builtin' && (s2.preset === undefined || s2.preset === 'feedback')) ||
      (s2?.source === 'github' && (s2.preset === 'miniskydive' || s2.preset === 'openskydive'))
    )) throw Error('S2 来源、预设或参数不匹配')
  }
  if (wam !== undefined) {
    if (wam?.source === 'custom' && wam.preset === undefined) {
      horizon = settings('WAM', readSettings('WAM', wam.settings), kinematic, {
        horizonS: [0.02, 2], maxTravelM: [0.01, 2], maxYawRad: [0.01, 2],
      })
    } else if (wam?.source !== 'builtin' || wam.settings !== undefined ||
      (wam.preset !== undefined && wam.preset !== 'kinematic')) throw Error('WAM 来源、预设或参数不匹配')
  }
  return { gains, horizon, rules, preset: s2?.preset }
}

export function validateSupervisor(s2?: CanvasSupervisor, wam?: CanvasConfig): void {
  configure(s2, wam)
}

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))
const ratio = (length: number, limit: number) => length > limit ? limit / length : 1

/** 每次运行、每台机器人独立创建。elapsed 与 dt 均为模拟秒，速度在机体坐标系下。 */
export function createSupervisor(s2?: CanvasSupervisor, wam?: CanvasConfig) {
  const { gains, horizon, rules, preset } = configure(s2, wam)
  let lastTime = -1, segment = -1, heading = 0
  let lastX = 0, lastY = 0, correction = 0, nextObservation = 0
  let stopped: string | undefined

  function step({ command, dt, elapsed, position, yaw, tilt, segment: index, visualYawLimit }: Sample): Decision {
    if (visualYawLimit !== undefined && (!Number.isFinite(visualYawLimit) || visualYawLimit <= 0 || visualYawLimit > 0.25))
      throw Error('POLICY_VISUAL_YAW_LIMIT_INVALID')
    function stop(reason: string): Decision {
      stopped = reason
      return { stopReason: reason, command: { seconds: 0.02, vx: 0, vy: 0, yaw: 0 } }
    }
    if (stopped) return stop(stopped)
    if (!Number.isFinite(dt) || dt <= 0 || dt > 1 || !Number.isFinite(elapsed) || elapsed < 0 ||
        elapsed <= lastTime || !Number.isSafeInteger(index) || index < 0) return stop('控制周期或模拟时间异常')
    if (!Array.isArray(position) || position.length !== 3 ||
        ![...position, yaw, tilt].every(Number.isFinite) || tilt < 0) return stop('机器人位姿观测异常')
    if (tilt >= 0.8) return stop('机器人倾角达到 0.8 rad，停止控制')
    if (!command || !Number.isFinite(command.seconds) || command.seconds < 0.02 || command.seconds > 10 ||
        ![command.vx, command.vy, command.yaw].every(v => Number.isFinite(v) && Math.abs(v) <= 1))
      return stop('策略速度或持续时间超出控制范围')

    lastTime = elapsed
    let { vx, vy, yaw: rate } = command
    const idle = (!vx && !vy && !rate) || gains.speedScale === 0
    if (idle) vx = vy = rate = 0
    if (index !== segment || idle) {
      segment = index
      heading = yaw
      nextObservation = elapsed
      lastX = lastY = correction = 0
    }
    // 首个命中生效。规则不能覆盖上方的硬停止，也不能加速或更改运动方向。
    let factor = 1
    if (rules.length) {
      const signals = { elapsed, tilt, height: position[2], headingError: wrap(heading - yaw) }
      for (const [i, rule] of rules.entries()) {
        const observed = signals[rule.signal]
        if (!(rule.op === 'gt' ? observed > rule.value : observed < rule.value)) continue
        if (rule.action === 'stop') {
          const op = rule.op === 'gt' ? ' > ' : ' < '
          return stop('S2 自定义规则第 ' + (i + 1) + ' 项触发停止，' + rule.signal + op + rule.value)
        }
        factor = rule.action === 'hold' ? 0 : (rule.scale ?? 0.5)
        break
      }
    }
    if (s2 && !idle) {
      // approximatelabs/OpenSkydive@2f2d22dba34b67c223f39684430e4adb90030dfb
      // openskydive/motor.py 的 200 ms 动作块仅用于保持纠偏量，停车、限幅仍逐周期检查。
      if (elapsed + 1e-9 >= nextObservation) {
        correction = gains.headingGain * wrap(heading - yaw)
        nextObservation = elapsed + (preset === 'openskydive' ? 0.2 : 0)
      }
      const scale = Math.min(gains.speedScale, ratio(Math.hypot(vx, vy), gains.maxSpeed))
      vx *= scale
      vy *= scale
      if (preset === 'miniskydive') {
        // MiG-NJU/MiniSkydive@e8536aedc43d370a8874649cff9f2587ee637e5e
        // skydive-arena/robot/sim.py _control 的平面目标限步，改用于速度空间，单位 m/s²。
        // 同一动作段内切换方向时，不延续已经撤销的轴向运动。
        if (vx * lastX <= 0) lastX = 0
        if (vy * lastY <= 0) lastY = 0
        const delta = Math.hypot(vx - lastX, vy - lastY)
        const fraction = ratio(delta, 0.55 * dt)
        vx = lastX + fraction * (vx - lastX)
        vy = lastY + fraction * (vy - lastY)
      }
      const limit = Math.min(gains.maxYaw, wam ? horizon.maxYawRad / horizon.horizonS : 1, visualYawLimit ?? 1)
      const nominal = Math.sign(rate) * Math.min(Math.abs(rate) * gains.speedScale, limit)
      heading = wrap(heading + nominal * factor * dt)
      // 纠偏不反转显式转向，也不以纠偏量累积期望航向。
      const adjusted = visualYawLimit === undefined ? nominal + correction * gains.speedScale : nominal
      rate = Math.max(-limit, Math.min(limit, rate && rate * adjusted < 0 ? 0 : adjusted))
    }
    if (visualYawLimit !== undefined) rate = Math.max(-visualYawLimit, Math.min(visualYawLimit, rate))
    if (wam) {
      const { horizonS: t, maxTravelM, maxYawRad } = horizon
      const travelScale = ratio(Math.hypot(vx, vy) * t, maxTravelM)
      vx *= travelScale
      vy *= travelScale
      rate *= ratio(Math.abs(rate) * t, maxYawRad)
    }
    // 对已限幅的命令整体减速，确保 WAM 预测与实际下发一致。
    if (!factor) vx = vy = rate = 0
    else if (factor < 1) {
      vx *= factor
      vy *= factor
      rate *= factor
    }
    lastX = vx
    lastY = vy
    const result: Decision = { command: { seconds: command.seconds, vx, vy, yaw: rate } }
    if (wam) {
      // 恒定机体速度的 SE(2) 积分，用弧长限行程。只预测运动学，不推断接触或避障。
      const t = horizon.horizonS
      const half = rate * t / 2
      const duration = t * (half === 0 ? 1 : Math.sin(half) / half)
      const cos = Math.cos(yaw + half), sin = Math.sin(yaw + half)
      result.prediction = {
        x: position[0] + duration * (cos * vx - sin * vy),
        y: position[1] + duration * (sin * vx + cos * vy),
        yaw: wrap(yaw + 2 * half),
      }
    }
    return result
  }
  return { step }
}
