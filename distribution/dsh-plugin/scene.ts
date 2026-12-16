import { join } from 'node:path'
import { apply as applyScene, inject, name } from '../../packages/scene-kit/src/plugin.ts'
import { dataRoot, mujocoPython, packageRoot } from './paths.ts'

export { inject, name }

export async function apply(ctx: Parameters<typeof applyScene>[0]) {
  const root = dataRoot()
  await applyScene(ctx, {
    productRoot: packageRoot,
    algorithmPython: mujocoPython(),
    dataRoot: join(root, 'catalog'),
    layout: {
      worlds: join(root, 'worlds'),
      assets: join(root, 'assets'),
      robots: join(root, 'robots'),
      cache: join(root, 'cache'),
      catalog: join(root, 'catalog'),
    },
    defaultStorage: 'materialized',
  })
}
