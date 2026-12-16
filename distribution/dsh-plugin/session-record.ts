import * as dshSessionStore from '@deepseek-ai/dsh-session-store'
import type { Session, SessionEventMap } from '@deepseek-ai/dsh-session'

type RecordType = `plugin:${string}`

const { appendPluginRecord } = dshSessionStore as unknown as {
  appendPluginRecord(session: Session, type: RecordType, data: unknown): void
}

export function appendSessionRecord<K extends keyof SessionEventMap & `lyapunov/${string}`>(
  session: Session, type: K, data: SessionEventMap[K],
): void {
  appendPluginRecord(session, `plugin:${type}`, data)
}
