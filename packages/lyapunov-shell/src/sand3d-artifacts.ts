import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { SceneOperations } from '../../scene-kit/src/operations.ts'
import { run } from '../../lyapunov-product-bundle/src/reconstruction-runtime.ts'
import { validateSandSpec, type SandFormat, type SandSpec, type SandView } from './sand3d-contract.ts'

export const sandTypes = {
  glb: 'model/gltf-binary',
  usda: 'application/octet-stream',
  zip: 'application/zip',
} as const

const formats = Object.keys(sandTypes) as SandFormat[]
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export async function sandDirectory(path: string, fresh = false) {
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (e) {
    if (fresh || (e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const st = await lstat(path)
  if (!st.isDirectory() || await realpath(path) !== path) throw Error('资产目录包含链接，已停止写入。')
}

export async function sandRead(dir: string, format: SandFormat, digest?: string) {
  if (!Object.hasOwn(sandTypes, format)) throw Error('未知下载格式。')
  const path = join(dir, 'output', 'asset.' + format)
  const invalid = () => Error('资产文件缺失或已改变，请重新生成。')
  if (await realpath(path).catch(() => '') !== path) throw invalid()
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 16 || stat.size > 16 * 1024 * 1024) throw invalid()
    const bytes = await handle.readFile()
    if (bytes.length !== stat.size || (digest && hash(bytes) !== digest)) throw invalid()
    if (format === 'glb') {
      if (bytes.length < 28 || bytes.toString('ascii', 0, 4) !== 'glTF' ||
          bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length ||
          bytes.readUInt32LE(16) !== 0x4e4f534a) throw invalid()
      const size = bytes.readUInt32LE(12)
      if (size > bytes.length - 28) throw invalid()
      const doc = JSON.parse(bytes.toString('utf8', 20, 20 + size))
      if (doc?.asset?.version !== '2.0' || !Array.isArray(doc.meshes) || !doc.meshes.length ||
          !Array.isArray(doc.buffers) || doc.buffers.length !== 1 || 'uri' in doc.buffers[0] ||
          doc.images?.some((image: object) => 'uri' in image)) throw invalid()
    }
    if (format === 'usda' && !bytes.subarray(0, 9).equals(Buffer.from('#usda 1.0'))) throw invalid()
    if (format === 'zip' && bytes.readUInt32LE(0) !== 0x04034b50) throw invalid()
    return bytes
  } finally {
    await handle.close()
  }
}

export async function runSandGenerator(
  python: string, script: string, dir: string, input: SandSpec, signal: AbortSignal,
) {
  const spec = validateSandSpec(input)
  signal.throwIfAborted()
  await sandDirectory(dir, true)
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin', HOME: dir, TMPDIR: dir, LANG: 'C.UTF-8',
    HF_ENDPOINT: 'https://hf-mirror.com', HF_HUB_OFFLINE: '1', CUDA_VISIBLE_DEVICES: '-1',
    OMP_NUM_THREADS: '2', OPENBLAS_NUM_THREADS: '1', BLENDER_USER_CONFIG: join(dir, '.blender'),
    XDG_CONFIG_HOME: join(dir, '.config'), XDG_CACHE_HOME: join(dir, '.cache'),
  }
  let receipt: string | undefined
  await run(python, ['-I', '-B', script, JSON.stringify(spec)], signal, line => {
    if (line.startsWith('SAND3D_RESULT ')) {
      if (receipt) throw Error('重复的生成回执。')
      receipt = line.slice('SAND3D_RESULT '.length)
    }
  }, { cwd: dir, env })
  signal.throwIfAborted()
  if (!receipt || receipt.length > 4096) throw Error('sand3d 没有返回完整的建模回执。')
  const { vertices, faces, boundsMm, sand3d, blender, seconds } = JSON.parse(receipt)
  const expected = [spec.width, spec.depth, spec.height]
  if (spec.kind === 'door') { expected[0] += 185; expected[1] += 108; expected[2] += 120 }
  if (![vertices, faces].every(x => Number.isSafeInteger(x) && x > 0 && x < 1000000) ||
      !Array.isArray(boundsMm) || boundsMm.length !== 3 ||
      boundsMm.some((x, i) => !Number.isFinite(x) || Math.abs(x - expected[i]) > .1) ||
      sand3d !== '1.8.0' || !Number.isFinite(seconds) || seconds < 0 ||
      typeof blender !== 'string' || !/^5\.2\.\d+(\sLTS)?$/.test(blender))
    throw Error('sand3d 生成的网格或实际尺寸与目标不符。')
  const sha256 = {} as Record<SandFormat, string>
  let bytes = 0
  for (const format of formats) {
    const file = await sandRead(dir, format)
    sha256[format] = hash(file)
    if (format === 'glb') bytes = file.length
  }
  const result: NonNullable<SandView['result']> = { bytes, vertices, faces, boundsMm, formats }
  signal.throwIfAborted()
  if (await realpath(dir) !== dir) throw Error('资产目录已改变。')
  await writeFile(join(dir, 'result.json'), JSON.stringify({ spec, result, sha256, sand3d, blender, seconds }), {
    flag: 'wx', mode: 0o600, signal,
  })
  return { result, sha256 }
}

/** 仅注册显示网格。碰撞、质量和执行器需要再配置，不能由 GLB 自动推断。 */
export async function importSandAsset(
  scene: SceneOperations, dir: string, name: string, sha256: string, check: () => void,
) {
  await sandRead(dir, 'glb', sha256)
  check()
  return scene.import({
    path: join(dir, 'output', 'asset.glb'), name, category: 'object', physicalize: false,
    storage: scene.layout.split ? 'materialized' : 'cas', folder: 'sand3d', tags: ['sand3d'],
  })
}
