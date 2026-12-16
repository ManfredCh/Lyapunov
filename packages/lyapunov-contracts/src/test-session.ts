import type { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, checkSessionLog, SessionLogOffset, type Session, type SessionEvent, type SessionHeaderMeta, type SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'

/** 测试用同步挂载：等价于 DSH 0.3.0 的 SessionData(Memory) + SessionStore + SessionProjectionRegistry 组合。 */
export function mountTestSessions(ctx: Context): void {
  if (!ctx.get('sessionData')) new MemorySessionDataService(ctx)
  if (!ctx.get('sessions')) new SessionStore(ctx)
  if (!ctx.get('sessionProjections')) new SessionProjectionRegistry(ctx)
}

export interface CreateTestSessionOptions {
  readonly seed?: readonly SessionEvent[]
  readonly meta?: SessionHeaderMeta
  readonly inheritedEventCount?: SessionLogOffset
}

/** 测试用同步建会话：兼容 0.2.2 的 `(id, { meta, seed })` 与 `(id, seed, meta)` 两种测试写法。 */
export function createTestSession(
  ctx: Context,
  id: SessionId,
  optionsOrSeed?: CreateTestSessionOptions | readonly SessionEvent[],
  metaArg?: SessionHeaderMeta,
  inheritedEventCountArg?: SessionLogOffset,
): Session {
  mountTestSessions(ctx)
  const dataService = ctx.get('sessionData')!
  const isOptions = optionsOrSeed !== undefined && !Array.isArray(optionsOrSeed)
  const seed = isOptions ? (optionsOrSeed as CreateTestSessionOptions).seed : optionsOrSeed as readonly SessionEvent[] | undefined
  const meta = isOptions ? (optionsOrSeed as CreateTestSessionOptions).meta : metaArg
  const inheritedEventCount = isOptions ? (optionsOrSeed as CreateTestSessionOptions).inheritedEventCount : inheritedEventCountArg
  const header = buildSessionHeader(id, meta)
  const log = checkSessionLog(id, header, seed, inheritedEventCount ?? SessionLogOffset(0), 'snapshot')
  const data = new ArraySessionData(log, dataService)
  const session = ctx.get('sessions')!.prepare(data, { mode: 'create' })
  ctx.get('sessions')!.enter(session)
  ctx.get('sessions')!.announce(session)
  return session
}
