import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { apply as applyPolicy, inject, name } from '../../packages/policy-registry/src/plugin.ts'
import { dataRoot, mujocoPython, packageRoot } from './paths.ts'

export { inject, name }

export async function apply(ctx: Parameters<typeof applyPolicy>[0]) {
  const skillPacksRoot = join(dataRoot(), 'packs')
  await mkdir(skillPacksRoot, { recursive: true })
  for (const entry of await readdir(join(packageRoot, 'packs'), { withFileTypes: true })) {
    if (entry.isDirectory()) await mkdir(join(skillPacksRoot, entry.name), { recursive: true })
  }
  applyPolicy(ctx, {
    guest: true,
    dataDirectory: join(dataRoot(), 'cache'),
    pythonPath: process.env.LYAPUNOV_POLICY_PYTHON?.trim() || mujocoPython(),
    skillPacksRoot,
  })
}
