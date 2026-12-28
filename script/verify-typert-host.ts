// 发布前用发行 Node 导入真实生成文件。任一 Typert 声明加载失败都会撤销同一批远程接口。
import { globSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const stage = realpathSync(process.argv[2]!)
const sdk = join(stage, process.argv[3]!)
const files = globSync('packages/**/lib/typert.host.js', { cwd: sdk, exclude: ['**/node_modules/**'] })
if (!files.includes('packages/api/workspace-controller/lib/typert.host.js'))
  throw Error('TYPERT_WORKSPACE_DECLARATION_MISSING')
for (const file of files) {
  const entry = join(sdk, file)
  // 生成器引用 SDK 根 zod，不能借用构建机上层 node_modules。
  const resolved = realpathSync(createRequire(entry).resolve('zod'))
  if (!resolved.startsWith(stage + sep)) throw Error('TYPERT_DEPENDENCY_OUTSIDE_PACKAGE: ' + relative(stage, resolved))
  try {
    await import(pathToFileURL(entry).href)
  } catch (error) {
    throw Error('TYPERT_IMPORT_FAILED: ' + file, { cause: error })
  }
}
console.log(JSON.stringify({ phase: 'typert-host-imports', count: files.length }))
