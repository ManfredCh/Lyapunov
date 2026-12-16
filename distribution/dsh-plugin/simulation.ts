import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { readEngineLicenses, resolveEngine } from '../../script/engine-preference.ts'
import { dataRoot, engineEnvironment, packageRoot } from './paths.ts'

export const inject = ['tools', 'commands']

export async function apply(ctx: Context) {
  const env = engineEnvironment()
  const { engine } = resolveEngine({ productRoot: packageRoot, env })
  const root = dataRoot()
  const productRoots = [join(root, 'captures'), join(root, 'recordings')]
  const domainRoots = ['worlds', 'assets', 'robots', 'cache'].map(domain => join(root, domain))
  const readOnlyRoots = (python: string) => [packageRoot, dirname(dirname(python)), ...domainRoots]
  switch (engine) {
    case 'none':
      return
    case 'mujoco': {
      const provider = await import('./mujoco.ts')
      provider.apply(ctx)
      return
    }
    case 'isaac': {
      if (!readEngineLicenses(env).isaac) throw new Error('ISAAC_LICENSE_REQUIRED: 请先在物理引擎设置中接受 Isaac 许可')
      const { apply: applyIsaac, effectiveIsaacEngineConfig } = await import('../../packages/sim-isaac/src/plugin.ts')
      const pythonPath = env.LYAPUNOV_ISAAC_PYTHON!
      const config = effectiveIsaacEngineConfig({
        physicsDevice: env.LYAPUNOV_ISAAC_PHYSICS_DEVICE as 'cpu' | 'cuda:0' | undefined,
        rendering: env.LYAPUNOV_ISAAC_RENDERING as 'none' | 'rtx' | undefined,
      })
      applyIsaac(ctx, {
        ...config, pythonPath, readOnlyRoots: readOnlyRoots(pythonPath), productRoots,
        workerPath: join(packageRoot, 'packages/sim-isaac/python/worker.py'),
        cacheRoot: join(root, 'cache', 'provider-cache', 'isaac'),
      })
      return
    }
    case 'newton': {
      const { apply: applyNewton } = await import('../../packages/sim-newton/src/plugin.ts')
      const pythonPath = env.LYAPUNOV_NEWTON_PYTHON!
      applyNewton(ctx, {
        pythonPath, readOnlyRoots: readOnlyRoots(pythonPath), productRoots,
        workerPath: join(packageRoot, 'packages/sim-newton/python/worker.py'),
        cacheRoot: join(root, 'cache', 'provider-cache', 'newton'),
      })
      return
    }
    case 'benchmark': {
      const provider = env.LYAPUNOV_BENCHMARK_PROVIDER?.trim().toLowerCase() || 'libero'
      if (provider === 'gymnasium') {
        const { apply: applyGymnasium } = await import('../../packages/benchmark-gymnasium/src/plugin.ts')
        applyGymnasium(ctx, {
          pythonPath: env.LYAPUNOV_GYMNASIUM_PYTHON || join(root, 'bench', 'gymnasium-env', 'bin', 'python'),
          workerPath: join(packageRoot, 'packages/benchmark-gymnasium/python/worker.py'),
          isolatedRoot: join(root, 'bench', 'gymnasium'),
          outputRoot: join(root, 'bench-runs'),
        })
        return
      }
      if (provider !== 'libero') throw new Error('BENCHMARK_PROVIDER_UNSUPPORTED: ' + provider)
      const { apply: applyLibero } = await import('../../packages/benchmark-libero/src/plugin.ts')
      applyLibero(ctx, {
        pythonPath: env.LYAPUNOV_LIBERO_PYTHON || join(root, 'bench', 'libero-env', 'bin', 'python'),
        workerPath: join(packageRoot, 'packages/benchmark-libero/python/worker.py'),
        sceneDataRoot: join(root, 'worlds'),
        isolatedRoot: join(root, 'bench'),
      })
    }
  }
}
