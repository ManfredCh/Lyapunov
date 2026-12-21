/** Windows x64 local preview. Run with Node 24 after building the SDK, desktop and plugins. */
import { builtinModules, createRequire } from 'node:module'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { collectRuntimePackages, type PackageNode } from './runtime-packages.ts'
import { stampDesktopAppVersion } from '../distribution/linux/payload-contract.ts'
import { resolveSdkPython } from '../packages/lyapunov-product-bundle/src/sdk-python.mjs'

const root = resolve(import.meta.dirname, '..')
const [output, nodeLicense] = process.argv.slice(2)
if (process.platform !== 'win32' || process.arch !== 'x64' || !output || !nodeLicense)
  throw Error('需要 Windows x64 和参数 <全新打包目录> <Node LICENSE>')
const stage = resolve(output)
const product = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const lock = JSON.parse(readFileSync(join(root, 'UPSTREAM_LOCK.json'), 'utf8'))
const upstream = realpathSync(join(root, lock.directory))
const license = readFileSync(nodeLicense)
if (process.version !== 'v24.22.3' || createHash('sha256').update(license).digest('hex') !== '5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace')
  throw Error('本地预览包需要 Node v24.22.3 与对应的官方 LICENSE')
const inside = (path: string) => path !== '' && !isAbsolute(path) && !path.split(sep).includes('..')
function workspace(source: string) {
  for (const [base, dest] of [[upstream,lock.directory],[join(root,'packages'),'packages'],[join(root,'distribution'),'distribution']]) {
    const part = relative(base, source)
    if (inside(part) && !part.split(sep).includes('node_modules')) return join(dest, part)
  }
  return null
}
const nodes = new Map<string, PackageNode>()
const { rootLinks } = await collectRuntimePackages(root, product, nodes, builtinModules, workspace)
for (const name of ['node-addon-require-builtin', 'node-addon-require-builtin-win32-x64-msvc']) {
  const matches = [...nodes.values()].filter(n => n.manifest.name === name)
  if (matches.length !== 1) throw Error('原生入口不唯一 ' + name)
  rootLinks.set(name, matches[0]!)
}
mkdirSync(stage)
const links: [string,string][] = []
const omit = new Set(['node_modules','.git','.runtime','.DS_Store','test','tests','__tests__','fixtures','coverage','__pycache__','.npmrc','.pnpm-store'])
function copy(src: string, dest: string) {
  if (!inside(dest)) throw Error('载荷路径越界 ' + dest)
  const target = join(stage, dest)
  mkdirSync(dirname(target), { recursive:true })
  cpSync(src,target,{recursive:true,errorOnExist:true,force:false,filter(path) {
    const name = path.split(sep).at(-1)!
    if (omit.has(name) || name === 'default_app.asar' || /^\.env|\.(log|tsbuildinfo|map|pyc)$|\.(test|spec)\.[cm]?[jt]sx?$/.test(name)) return false
    if (lstatSync(path).isSymbolicLink()) throw Error('未声明的载荷链接 ' + path)
    return true
  }})
}
let count = 0
for (const n of nodes.values()) {
  if (!workspace(n.source)) n.destination = join('.modules', String(count++), 'node_modules', n.manifest.name)
}
for (const n of nodes.values()) {
  copy(n.source,n.destination)
  const dir = join(n.destination,'node_modules')
  for (const [name,dep] of n.dependencies) links.push([join(dir,name),dep.destination])
}
for (const [name,n] of rootLinks) links.push([join('node_modules',name),n.destination])
// DSH 生成的 typert.host.js 从 SDK 根解析 zod。file-reference 和 web 没有单独声明它。
const zod = nodes.get(realpathSync(join(upstream,'node_modules/zod')))
if (!zod) throw Error('找不到 DSH 生成接口依赖的 zod')
links.push([join(lock.directory,'node_modules/zod'),zod.destination])
for (const path of ['LICENSE','NOTICE','UPSTREAM_LOCK.json','materials/robots/franka_panda','distribution/windows/install.mjs','script/verify-windows-mujoco.ts','script/verify-windows-trajectory.ts'])
  copy(join(root,path),path)
copy(join(upstream,'LICENSE'),'DSH-LICENSE')
writeFileSync(join(stage,lock.directory,'package.json'), JSON.stringify({name:'@deepseek-ai/dsh-root',private:true,type:'module',version:lock.version}))
writeFileSync(join(stage,'package.json'),JSON.stringify({name:'lyapunov-dsh',version:product.version,private:true,type:'module',license:product.license}))
stampDesktopAppVersion(stage,product.version)
copy(process.execPath,'runtime/node/node.exe')
writeFileSync(join(stage,'runtime/node/LICENSE'),license)
const electron = createRequire(join(root,'packages/desktop/package.json'))('electron')
copy(dirname(electron),'runtime/electron')
const app = join(stage,'runtime/electron/resources/app')
mkdirSync(app)
writeFileSync(join(app,'package.json'),JSON.stringify({name:'lyapunov-dsh',version:product.version,main:'main.mjs',type:'module'}))
copy(join(root,'distribution/windows/main.mjs'),'runtime/electron/resources/app/main.mjs')
execFileSync(resolveSdkPython(root,'mujoco').python,['-I',join(root,'distribution/windows/stage-python.py'),join(stage,'runtime/python')],{stdio:'inherit'})
for (const path of [join(lock.directory,'apps/cli/lib/bin.js'),'packages/desktop/dist/main.js','packages/motion-ompl/dist/plan.py','runtime/python/python.exe']) {
  if (!existsSync(join(stage,path))) throw Error('缺少文件 ' + path)
}
writeFileSync(join(stage,'links.json'),JSON.stringify(links))
console.log({packages:nodes.size,links:links.length,stage})
