import { join, resolve } from 'node:path'
import { readFile } from 'node:fs/promises'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment/types'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import { apply as applyWorkbench, inject as workbenchInject, name } from '../../packages/lyapunov-shell/src/plugin.ts'
import { glbJSON } from '../../packages/scene-kit/src/formats.ts'
import { dataRoot, engineEnvironment } from './paths.ts'
import { resolveEngine } from '../../script/engine-preference.ts'
import { appendSessionRecord } from './session-record.ts'

export { name }
export const inject = [...workbenchInject, 'fileUploads']

export async function apply(ctx: Parameters<typeof applyWorkbench>[0]) {
  const root = dataRoot()
  const productRoot = resolve(import.meta.dirname, '../../..')
  const engineEnv = engineEnvironment()
  const { engine } = resolveEngine({ productRoot, env: engineEnv })
  await applyWorkbench(ctx, {
    productRoot,
    catalogRoot: join(root, 'catalog'),
    captureRoot: join(root, 'captures'),
    recordingRoot: join(root, 'recordings'),
    pluginRuntime: {
      engine, engineEnv, appendSessionRecord,
      async resolveImportUpload(agent, receiptId, signal) {
        const staged = ctx.fileUploads.resolve(agent, receiptId as Parameters<typeof ctx.fileUploads.resolve>[1]) as
          FileAttachmentRef | { type: 'file'; attachment: FileAttachmentRef } | { type: 'image' } | undefined
        const file = staged && ('type' in staged ? staged.type === 'file' ? staged.attachment : undefined : staged)
        if (!file || !/\.glb$/i.test(file.name)) {
          throw new Error('GLB_UPLOAD_REQUIRED: 请在当前会话重新上传单文件 GLB')
        }
        if (file.bytes > 64 * 1024 * 1024) throw new Error('GLB_UPLOAD_TOO_LARGE: 单文件 GLB 上限为 64 MiB')
        const path = ctx.attachments.fileHostPath(file)
        if (!path) throw new Error('GLB_UPLOAD_UNAVAILABLE: 当前宿主无法读取上传文件')
        const gltf = glbJSON(await readFile(path, { signal }))
        if ([...gltf.buffers ?? [], ...gltf.images ?? []].some(item => typeof item?.uri === 'string' && !item.uri.startsWith('data:'))) {
          throw new Error('GLB_EXTERNAL_DEPENDENCY: 请导出含贴图和网格的单文件 GLB')
        }
        return path
      },
    },
  })
}
