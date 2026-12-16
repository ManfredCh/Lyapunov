import { join } from 'node:path'
import { apply as applyTaskCheck, inject } from '../../packages/sim-task-check/src/plugin.ts'
import { dataRoot } from './paths.ts'

export { inject }

export function apply(ctx: Parameters<typeof applyTaskCheck>[0]) {
  applyTaskCheck(ctx, { packsDirectory: join(dataRoot(), 'packs') })
}
