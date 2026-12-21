// Electron packaged entry. Resolve everything relative to the installed copy.
import { join, resolve, delimiter } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app } from 'electron'
const root = resolve(import.meta.dirname, '../../../..')
const data = join(root, 'userdata')
for (const name of ['NODE_OPTIONS','NODE_PATH','PYTHONPATH','PYTHONHOME','PYTHONUSERBASE','PYTHONSTARTUP']) delete process.env[name]
Object.assign(process.env, {
  LYAPUNOV_PRODUCT_ROOT: root,
  LYAPUNOV_DESKTOP_DATA_DIR: join(data,'desktop'),
  LYAPUNOV_ENGINE_PREFERENCE_FILE: join(data,'engine.json'),
  LYAPUNOV_MUJOCO_PYTHON: join(root,'runtime/python/python.exe'),
  TEMP: join(data,'tmp'), TMP: join(data,'tmp'),
  PATH: join(root,'runtime/node') + delimiter + process.env.PATH,
  HF_ENDPOINT: 'https://hf-mirror.com',
  PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', NODE_ENV: 'production',
})
app.setPath('userData', process.env.LYAPUNOV_DESKTOP_DATA_DIR)
await import(pathToFileURL(join(root,'packages/desktop/dist/main.js')).href)
