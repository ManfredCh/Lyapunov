import { join } from 'node:path'
import { apply as applySkills, inject } from '@deepseek-ai/dsh-skill-filesystem'
import { packageRoot } from './paths.ts'

export { inject }

export function apply(ctx: Parameters<typeof applySkills>[0]) {
  applySkills(ctx, {
    providerName: 'lyapunov',
    includeDefaultRoots: false,
    customSkillDirs: [
      join(packageRoot, 'skills'),
      join(packageRoot, 'skill-groups/workbench'),
      join(packageRoot, 'skill-groups/blender'),
    ],
  })
}
