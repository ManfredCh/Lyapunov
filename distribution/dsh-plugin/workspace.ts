import { join } from 'node:path'
import { apply as applyWorkspace, inject, name } from '../../packages/lyapunov-workspace/src/plugin.ts'
import { dataRoot } from './paths.ts'

export { inject, name }

export async function apply(ctx: Parameters<typeof applyWorkspace>[0]) {
  const root = dataRoot()
  await applyWorkspace(ctx, {
    dataDirectory: join(root, 'review-comments'),
    cacheRoot: join(root, 'cache'),
  })
}
