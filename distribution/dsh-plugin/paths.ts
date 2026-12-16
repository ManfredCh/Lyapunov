import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { resolveSdkPython } from '../../packages/lyapunov-product-bundle/src/sdk-python.mjs'

export const packageRoot = resolve(import.meta.dirname, '../../..')

export function dataRoot() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return resolve(home, 'lyapunov')
}

export function mujocoPython() {
  return resolveSdkPython(packageRoot, 'mujoco', engineEnvironment()).python
}

export function engineEnvironment(): NodeJS.ProcessEnv {
  const root = dataRoot()
  return {
    ...process.env,
    LYAPUNOV_PLUGIN_DATA_ROOT: root,
    LYAPUNOV_ENGINE_PREFERENCE_FILE: join(root, 'engine.json'),
    LYAPUNOV_ISAAC_PYTHON: process.env.LYAPUNOV_ISAAC_PYTHON?.trim() || join(root, 'isaac', 'bin', 'python'),
    LYAPUNOV_NEWTON_PYTHON: process.env.LYAPUNOV_NEWTON_PYTHON?.trim() || join(root, 'newton', 'bin', 'python'),
  }
}
