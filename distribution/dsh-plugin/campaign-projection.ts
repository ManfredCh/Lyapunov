import type { Context } from '@deepseek-ai/cordis'
import { applyCampaignProjection, inject, name } from '../../packages/lyapunov-shell/src/campaign-projection.ts'
import { appendSessionRecord } from './session-record.ts'

export { inject, name }

export async function apply(ctx: Context): Promise<void> {
  await applyCampaignProjection(ctx, appendSessionRecord).settle()
}
