import { join } from 'node:path'
import { apply as applyWorkflows, inject, name } from '../../packages/robot-workflows/src/plugin.ts'
import { dataRoot } from './paths.ts'

export { inject, name }

export function apply(ctx: Parameters<typeof applyWorkflows>[0]) {
  applyWorkflows(ctx, {
    recordingRoot: join(dataRoot(), 'recordings'),
    captureRoot: join(dataRoot(), 'captures'),
    labExportPython: process.env.LYAPUNOV_LAB_EXPORT_PYTHON,
    offlineUsdPython: process.env.LYAPUNOV_OFFLINE_USD_PYTHON,
    nurecPython: process.env.LYAPUNOV_ISAAC_PYTHON,
    labMimicPython: process.env.LYAPUNOV_LAB_MIMIC_PYTHON,
    labSourceRoot: process.env.LYAPUNOV_LAB_SOURCE_ROOT,
    simfoundryPython: process.env.LYAPUNOV_SIMFOUNDRY_PYTHON,
    simfoundryRoot: process.env.LYAPUNOV_SIMFOUNDRY_ROOT,
  })
}
