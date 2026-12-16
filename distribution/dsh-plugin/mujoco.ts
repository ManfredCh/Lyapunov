import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { apply as applyMuJoCo, inject, name } from '../../packages/sim-mujoco/src/plugin.ts'
import { dataRoot, mujocoPython, packageRoot } from './paths.ts'

export { inject, name }

export function apply(ctx: Parameters<typeof applyMuJoCo>[0]) {
  const root = dataRoot()
  const python = mujocoPython()
  const domainRoots = ['worlds', 'assets', 'robots', 'cache'].map(domain => join(root, domain))
  for (const directory of domainRoots) mkdirSync(directory, { recursive: true })
  applyMuJoCo(ctx, {
    pythonPath: python,
    workerPath: join(packageRoot, 'packages/sim-mujoco/python/worker.py'),
    humanComputeDevice: 'cpu',
    readOnlyRoots: [packageRoot, dirname(dirname(python)), ...domainRoots],
    productRoots: [join(root, 'captures'), join(root, 'recordings')],
  })
}
