/**
 * Freefall / OpenSkydive-style line-oriented command DSL parser & coordinate normalizer.
 *
 * Supports:
 *  - `click X Y [left|right|middle] [x2]` / `doubleclick X Y` / `rightclick X Y`
 *  - `type "literal text"`
 *  - `key Ctrl+Shift+T`
 *  - `scroll up|down|left|right [pages] [at X Y]`
 *  - `drag X1 Y1 to X2 Y2`
 *  - `wait MS` / `sleep MS`
 *  - `focus` / `activate`
 *  - `point "Apply"` (semantic element targeting)
 *
 * Coordinate spaces:
 *  - `pixel`    : raw capture pixel coordinates (default)
 *  - `unit`     : normalized [0..1] (DeskDive convention) scaled to frame width/height
 *  - `norm1000` : normalized [0..1000] (Opensky convention) scaled to frame width/height
 */
import type { LiveCuaAction, LiveCuaDelivery } from './types.ts'

export type CoordSpace = 'pixel' | 'unit' | 'norm1000'

export interface DslParseOptions {
  coordSpace?: CoordSpace
  /** Reference frame width in capture pixels (required when coordSpace is 'unit' or 'norm1000'). */
  frameWidth?: number
  /** Reference frame height in capture pixels (required when coordSpace is 'unit' or 'norm1000'). */
  frameHeight?: number
  defaultDelivery?: LiveCuaDelivery
}

export interface ParsedPointInstruction {
  kind: 'point'
  instruction: string
}

export type ParsedDslAction = LiveCuaAction | ParsedPointInstruction

function scaleCoord(value: number, axis: 'x' | 'y', options: DslParseOptions): number {
  const space = options.coordSpace ?? 'pixel'
  if (space === 'pixel') return value
  const dim = axis === 'x' ? options.frameWidth : options.frameHeight
  if (!(typeof dim === 'number' && dim > 0 && Number.isFinite(dim))) {
    throw new Error(`LIVE_CUA_COORD_DIM_REQUIRED: coordSpace '${space}' requires positive frameWidth/frameHeight`)
  }
  if (space === 'unit') {
    if (value < 0 || value > 1) throw new Error(`LIVE_CUA_COORD_OUT_OF_RANGE: unit coordinate ${value} must be in [0, 1]`)
    return Math.round(value * dim)
  }
  if (value < 0 || value > 1000) throw new Error(`LIVE_CUA_COORD_OUT_OF_RANGE: norm1000 coordinate ${value} must be in [0, 1000]`)
  return Math.round((value / 1000) * dim)
}

function unquote(raw: string): string {
  const trimmed = raw.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    const inner = trimmed.slice(1, -1)
    return inner.replace(/\\(["'\\ntr])/g, (_m, ch: string) => {
      if (ch === 'n') return '\n'
      if (ch === 't') return '\t'
      if (ch === 'r') return '\r'
      return ch
    })
  }
  return trimmed
}

function num(token: string, label: string): number {
  const value = Number(token)
  if (!Number.isFinite(value)) throw new Error(`LIVE_CUA_DSL_INVALID_NUMBER: ${label}=${token}`)
  return value
}

/** Parse one Freefall/OpenSkydive command line into a validated structured action. */
export function parseDslLine(rawLine: string, options: DslParseOptions = {}): ParsedDslAction | null {
  const line = rawLine.trim()
  if (!line || line.startsWith('#') || line.startsWith('//')) return null
  const delivery = options.defaultDelivery

  // type "..."
  const typeMatch = /^type(?:_text)?\s+([\s\S]+)$/i.exec(line)
  if (typeMatch) {
    const text = unquote(typeMatch[1]!)
    if (!text.length) throw new Error('LIVE_CUA_DSL_EMPTY_TEXT')
    return { kind: 'type_text', text, ...(delivery ? { delivery } : {}) }
  }

  // point "..."
  const pointMatch = /^point\s+([\s\S]+)$/i.exec(line)
  if (pointMatch) {
    const instruction = unquote(pointMatch[1]!)
    if (!instruction.trim()) throw new Error('LIVE_CUA_DSL_EMPTY_POINT')
    return { kind: 'point', instruction: instruction.trim() }
  }

  // key Ctrl+L
  const keyMatch = /^(?:key|press_key|press)\s+(\S+)$/i.exec(line)
  if (keyMatch) {
    return { kind: 'press_key', key: keyMatch[1]!, ...(delivery ? { delivery } : {}) }
  }

  // wait / sleep MS
  const waitMatch = /^(?:wait|sleep)\s+(\d+(?:\.\d+)?)\s*(ms|s)?$/i.exec(line)
  if (waitMatch) {
    const raw = num(waitMatch[1]!, 'duration')
    const ms = waitMatch[2]?.toLowerCase() === 's' ? Math.round(raw * 1000) : Math.round(raw)
    if (ms < 0 || ms > 10000) throw new Error('LIVE_CUA_DSL_SLEEP_RANGE: must be 0..10000ms')
    return { kind: 'sleep', ms }
  }

  // focus / activate
  if (/^(?:focus|activate|activate_window)$/i.test(line)) {
    return { kind: 'activate_window' }
  }

  // drag X1 Y1 [to] X2 Y2
  const dragMatch = /^drag\s+(-?\d+(?:\.\d+)?)\s*,?\s*(-?\d+(?:\.\d+)?)\s+(?:to\s+)?(-?\d+(?:\.\d+)?)\s*,?\s*(-?\d+(?:\.\d+)?)$/i.exec(line)
  if (dragMatch) {
    return {
      kind: 'drag',
      startX: scaleCoord(num(dragMatch[1]!, 'startX'), 'x', options),
      startY: scaleCoord(num(dragMatch[2]!, 'startY'), 'y', options),
      endX: scaleCoord(num(dragMatch[3]!, 'endX'), 'x', options),
      endY: scaleCoord(num(dragMatch[4]!, 'endY'), 'y', options),
      ...(delivery ? { delivery } : {}),
    }
  }

  // scroll up|down|left|right [pages] [at X Y]
  const scrollMatch = /^scroll\s+(up|down|left|right)(?:\s+(-?\d+(?:\.\d+)?))?(?:\s+at\s+(-?\d+(?:\.\d+)?)\s*,?\s*(-?\d+(?:\.\d+)?))?$/i.exec(line)
  if (scrollMatch) {
    const direction = scrollMatch[1]!.toLowerCase() as 'up' | 'down' | 'left' | 'right'
    const pages = scrollMatch[2] !== undefined ? num(scrollMatch[2], 'pages') : undefined
    const x = scrollMatch[3] !== undefined ? scaleCoord(num(scrollMatch[3], 'x'), 'x', options) : undefined
    const y = scrollMatch[4] !== undefined ? scaleCoord(num(scrollMatch[4], 'y'), 'y', options) : undefined
    return {
      kind: 'scroll',
      direction,
      ...(pages !== undefined ? { pages } : {}),
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      ...(delivery ? { delivery } : {}),
    }
  }

  // click / doubleclick / rightclick / middleclick X Y [button] [xN]
  const clickMatch = /^(click|doubleclick|dblclick|rightclick|middleclick)\s+(-?\d+(?:\.\d+)?)\s*,?\s*(-?\d+(?:\.\d+)?)(?:\s+(left|right|middle))?(?:\s+x(\d+))?$/i.exec(line)
  if (clickMatch) {
    const verb = clickMatch[1]!.toLowerCase()
    const x = scaleCoord(num(clickMatch[2]!, 'x'), 'x', options)
    const y = scaleCoord(num(clickMatch[3]!, 'y'), 'y', options)
    const button = (clickMatch[4]?.toLowerCase() as 'left' | 'right' | 'middle' | undefined)
      ?? (verb === 'rightclick' ? 'right' : verb === 'middleclick' ? 'middle' : 'left')
    const clickCount = clickMatch[5] !== undefined
      ? Number(clickMatch[5])
      : (verb === 'doubleclick' || verb === 'dblclick' ? 2 : 1)
    return {
      kind: 'click',
      x,
      y,
      button,
      clickCount,
      ...(delivery ? { delivery } : {}),
    }
  }

  throw new Error(`LIVE_CUA_DSL_SYNTAX_ERROR: unrecognized command line: ${JSON.stringify(line)}`)
}

/** Parse a batch of DSL command lines, skipping blank lines and comments. */
export function parseDslLines(lines: readonly string[], options: DslParseOptions = {}): ParsedDslAction[] {
  const result: ParsedDslAction[] = []
  for (const raw of lines) {
    const parsed = parseDslLine(raw, options)
    if (parsed) result.push(parsed)
  }
  return result
}
