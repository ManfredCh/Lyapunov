/** 只编译完整的、按顺序执行的短行走指令。权限、绑定与实际执行仍由 DirectController 负责。 */
type Axis = 'vx' | 'vy' | 'yaw' | 'hold'
type Motion = { pattern: RegExp; axis: Axis; sign: number }

// 采用机体右手系。缺省沿用 localProgram 的前后和转向速度，侧移取较低速度。
// 限幅与 direct-draft 的显式行走指令一致，超限拒绝，不截断。
const limits = {
  vx: { speed: 0.2, max: 0.22 },
  vy: { speed: 0.12, max: 0.18 },
  yaw: { speed: 0.25, max: 0.3 },
  hold: { speed: 0, max: 0 },
}
const motions: Motion[] = [
  { pattern: /^(?:前进|前行|直行|(?:往|向)(?:正前方|前)(?:行走|移动|走|行进)?|(?:walk|go|move|step) forwards?\b)/, axis: 'vx', sign: 1 },
  { pattern: /^(?:后退|倒退|(?:往|向)后(?:行走|移动|走)?|(?:walk|go|move|step) back(?:wards?)?\b|back up\b)/, axis: 'vx', sign: -1 },
  { pattern: /^(?:(?:向|往)?左(?:侧|平|横)?移(?:动)?|(?:side[ -]?step|strafe|move sideways) left\b)/, axis: 'vy', sign: 1 },
  { pattern: /^(?:(?:向|往)?右(?:侧|平|横)?移(?:动)?|(?:side[ -]?step|strafe|move sideways) right\b)/, axis: 'vy', sign: -1 },
  { pattern: /^(?:(?:原地)?(?:向|往)?左(?:转(?:身|向)?|旋转)|(?:turn|rotate|pivot) (?:to the )?left\b)/, axis: 'yaw', sign: 1 },
  { pattern: /^(?:(?:原地)?(?:向|往)?右(?:转(?:身|向)?|旋转)|(?:turn|rotate|pivot) (?:to the )?right\b)/, axis: 'yaw', sign: -1 },
  { pattern: /^(?:(?:原地)?(?:站稳|站立|保持站立|停稳|静止)|停下|停步|暂停|stand(?: still)?\b|hold still\b|wait\b|pause\b)/, axis: 'hold', sign: 0 },
]
const stop = /^(?:停止|停下|停住|停步|停|暂停|stop|pause|halt)$/
// “前进并左转”可能要求同时运动。只有停下或明确给出的先后关系才按顺序拆分。
const zhLink = /后再|(?<=秒)后(?=向|往|左|右|停|站|前|后)|然后再?|接着|最后|再|并(?=停)/
const enLink = /(?:and )?(?:then|finally)\b|and(?= stop\b)/
const separator = new RegExp('[,，、;；。\\n]\\s*(?:' + zhLink.source + '|' + enLink.source + ')?|' +
  zhLink.source + '| (?:' + enLink.source + ') ')
const quantity = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+|[零〇一二两三四五六七八九十](?:点[零〇一二三四五六七八九]+)?|半)`
const units = '(弧度|米|rad(?:ians?)?|m(?:eters?|etres?)?)'
const rateStart = new RegExp('^(?:以|速度为?|at(?: a speed of)? )?\\s*每秒\\s*(' + quantity + ')\\s*' + units + '(?:的速度)?')
const rateEnd = new RegExp('^(?:以|速度为?|at(?: a speed of)? )?\\s*(' + quantity + ')\\s*' + units + '\\s*(?:每秒|/\\s*(?:秒|s\\b)|per second\\b)(?:的速度)?')
const duration = new RegExp('^(?:持续|for )?\\s*(' + quantity + '|one|two|half a)\\s*(?:秒(半)?|s(?:ec(?:ond)?s?)?\\b)')

function value(token: string) {
  if (token === 'one') return 1
  if (token === 'two') return 2
  if (token === '半' || token === 'half a') return 0.5
  if (token === '十') return 10
  const digits = token.replace('点', '.').replace('两', '二').replaceAll('〇', '零')
    .replace(/[零一二三四五六七八九]/g, c => String('零一二三四五六七八九'.indexOf(c)))
  if (!/^[+-]?(?:\d+|\d*\.\d{1,3})$/.test(digits)) throw Error('DIRECT_GAIT_LIMIT')
  return Number(digits)
}

function parseStep(input: string, last: boolean) {
  let rest = input.trim()
  if (stop.test(rest)) {
    if (!last) return
    rest = '站稳'
  }
  const leading = rateStart.exec(rest) ?? rateEnd.exec(rest)
  if (leading) rest = rest.slice(leading[0].length).trim()
  const motion = motions.find(m => m.pattern.test(rest))
  if (!motion) return
  rest = rest.replace(motion.pattern, '').trim()

  // 速度可在动词前后或时长后。只接收每类最多一个修饰词，必须消费整个短句。
  let rate = leading
  let time: RegExpExecArray | null = null
  while (rest) {
    const nextRate = rate ? null : rateStart.exec(rest) ?? rateEnd.exec(rest)
    if (nextRate) {
      rate = nextRate
      rest = rest.slice(nextRate[0].length).trim()
      continue
    }
    if (time) return
    time = duration.exec(rest)
    if (!time) return
    rest = rest.slice(time[0].length).trim()
  }
  if (time?.[2] && !/^(?:[12]|一|二|两)$/.test(time[1]!)) return
  const seconds = time ? value(time[1]!) + (time[2] ? 0.5 : 0) : 1
  const { axis, sign } = motion
  const speed = rate ? value(rate[1]!) : limits[axis].speed
  if (rate && (axis === 'hold' || /^(?:弧度|rad)/.test(rate[2]!) !== (axis === 'yaw')))
    throw Error('DIRECT_GAIT_UNIT')
  const ticks = Math.round(seconds * 50)
  if (seconds < 0.2 || seconds > 2.5 || Math.abs(seconds * 50 - ticks) > 1e-6 ||
      speed > limits[axis].max || (axis !== 'hold' && speed <= 0))
    throw Error('DIRECT_GAIT_LIMIT')
  const command = [axis === 'vx' ? sign * speed : 0, axis === 'vy' ? sign * speed : 0, axis === 'yaw' ? sign * speed : 0]
  return { ticks, line: 'policy(' + [seconds, ...command].join(',') + ')' }
}

/** 返回 undefined 表示本地文法不覆盖。独立停止由 stopIntent 处理，不生成新的动作。 */
export function compileGaitIntent(focus: string): string | undefined {
  if (typeof focus !== 'string' || focus.length > 4096) return
  const text = focus.trim().toLowerCase().replace(/[。！!.]$/, '').replace(/[ \t]+/g, ' ')
    .replace(/^(?:请|please )?\s*(?:立即|马上|现在|now |immediately )?\s*(?:改为|改成|切换为|(?:change|switch) to )?\s*(?:先|first )?/, '').trim()
  if (!text || stop.test(text)) return
  const parts = text.split(separator)
  const lines: string[] = []
  let ticks = 0
  for (const [index, part] of parts.entries()) {
    const step = parseStep(part, index === parts.length - 1)
    if (!step) return
    ticks += step.ticks
    if (ticks > 600 || index >= 8) throw Error('DIRECT_GAIT_LIMIT')
    if (lines.at(-1) === step.line) throw Error('DIRECT_GAIT_DUPLICATE')
    lines.push(step.line)
  }
  return lines.join('\n')
}
