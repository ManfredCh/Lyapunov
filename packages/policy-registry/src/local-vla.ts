import { huggingFaceEndpoint as regionalHub, type DownloadRegion } from '../../lyapunov-product-bundle/src/download-endpoints.ts'
import { copyFile, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { LIBERO_SMOLVLA_ID, LIBERO_SMOLVLA_REVISION, verifyPolicy } from './adapter.ts'
import { hashFile, policyDirectory, type PolicyManifest } from './source.ts'
import { recordLocalPolicyEntry } from './local-policy-library.ts'

// 仅接收明确选择的目录。固定版本在镜像上的三个原件逐个对账，禁止猜测任意权重的 VLA 语义。
const identity = { provider: 'huggingface' as const, modelId: LIBERO_SMOLVLA_ID, revision: LIBERO_SMOLVLA_REVISION }
const expected = [
  ['config.json', 2155, '1f3aa481f9c47e69425119926fae3dbde7e2a68451c9ae0b47b5faa8d3641b0e'],
  ['train_config.json', 5539, '156756717bd0b4d7bf2beef58b07381317fb0d9a56e4f88d6acd26866b7ef822'],
  ['model.safetensors', 906713328, 'bd8abaa3c17af27267ea85a20f57e02afca1747e9d2278c9395ee9090e5d4f91'],
] as const

async function verifyBytes(root: string, signal: AbortSignal) {
  for (const [file, size, sha] of expected) {
    signal.throwIfAborted()
    const path = join(root, file)
    const info = await lstat(path).catch(() => undefined)
    if (!info?.isFile() || info.size !== size || (await hashFile(path)).sha256 !== sha)
      throw Error('VLA_SOURCE_MISMATCH: ' + file)
  }
}

/** 先在独立目录校验，整包原子接入既有账户缓存。已存在但不匹配的目录不得覆盖。 */
export async function registerSmolVla(dataDirectory: string, folder: string, signal: AbortSignal, hfRegion: DownloadRegion = 'zh_CN') {
  const root = policyDirectory(dataDirectory, identity.provider, identity.modelId, identity.revision)
  await verifyBytes(folder, signal)
  const existing = await lstat(root).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e
  })
  if (existing) {
    if (!existing.isDirectory() || !(await verifyPolicy(dataDirectory, identity)).valid)
      throw Error('VLA_CACHE_CONFLICT')
    await verifyBytes(root, signal)
  } else {
    await mkdir(dirname(root), { recursive: true, mode: 0o700 })
    const tmp = await mkdtemp(join(dirname(root), '.vla-import-'))
    try {
      const files = expected.map(([path, bytes, sha256]) => ({
        path,
        bytes,
        sha256,
        revision: identity.revision,
        url: regionalHub(hfRegion) + '/' + identity.modelId + '/resolve/' + identity.revision + '/' + path,
      }))
      for (const file of files) {
        signal.throwIfAborted()
        await copyFile(join(folder, file.path), join(tmp, file.path))
      }
      await verifyBytes(tmp, signal)
      const manifest: PolicyManifest = {
        ...identity,
        resolvedRevision: identity.revision,
        status: 'DOWNLOADED',
        sourceFiles: files,
        files,
        metadata: { localRegistration: true },
        transfers: [],
        updatedAt: new Date().toISOString(),
        execution: { status: 'BLOCKED', reason: '请准备适配器并核对当前世界' },
      }
      await writeFile(join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
      signal.throwIfAborted()
      await rename(tmp, root)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  }
  signal.throwIfAborted()
  const localSource = {
    status: 'registered-package' as const,
    sourceBytesVerified: true,
    prepareFrom: 'cache' as const,
    identity,
    selectedRelativePath: 'model.safetensors',
    adapterId: 'libero-smolvla-v1',
    licenseUnchecked: true,
  }
  const localEntry = await recordLocalPolicyEntry(root, 'model.safetensors', basename(folder), localSource, 'vla')
  return { status: 'LOCAL_VLA_REGISTERED', identity, localSource, localEntry }
}
