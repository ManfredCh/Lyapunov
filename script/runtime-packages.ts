import { existsSync } from 'node:fs'
import { readFile, readdir, realpath } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'

type Manifest={name:string;version?:string;license?:unknown;dependencies?:Record<string,string>;optionalDependencies?:Record<string,string>;peerDependencies?:Record<string,string>;peerDependenciesMeta?:Record<string,{optional?:boolean}>;bin?:string|Record<string,string>}
export type PackageNode={source:string;destination:string;manifest:Manifest;dependencies:Map<string,PackageNode>}

export async function collectRuntimePackages(
  root: string, product: Manifest, nodes: Map<string, PackageNode>,
  builtinModules: readonly string[], workspaceDestination: (source: string) => string | null,
) {
const missingOptional: Array<{package:string;dependency:string}> = []
// 同一形状的链也会落在**依赖收闭**这一路：开发检出的 `node_modules/<scope>/<scope>`（本机实测 `@lyapunov/@lyapunov`）
// 经 realpath 落回它所在的 scope 目录自己，而那里没有 package.json ⇒ `collect()` 崩在裸 ENOENT 上，
// 报错里看不出"是链的问题"（2026-09-26 归档候选构建 0.47s 失败现场）。判据与 P10 的 D2 相同
// （`realpath(链接) === realpath(它所在目录)`），处置与上面的 copyPayload 同形：跳过 + 记账。
// 两处分列记账：`.upstream/**` 里的（载荷复制阶段）与 scope 目录里的（依赖收闭阶段）各自可查，不混成一个数。
const skippedSelfLinksInClosure:string[]=[]
async function locate(name:string,from:string){
  let dir=from
  for(;;){const found=join(dir,'node_modules',name);if(existsSync(join(found,'package.json')))return realpath(found);const parent=dirname(dir);if(parent===dir)break;dir=parent}
  throw new Error(`${from} 无法解析运行依赖 ${name}`)
}
/** 自指链接判据（P10 D2 原文）：`realpath(链接) === realpath(它所在的目录)` ⇒ 相对目标为空串，没有可交付语义。 */
async function resolvesToOwnParent(entry:string):Promise<boolean>{
  try{return await realpath(entry)===await realpath(dirname(entry))}catch{return false}
}
/** 读包清单：读不到就点名**是哪个路径**读不到，而不是把裸 ENOENT 抛给用户（裸 ENOENT 看不出是链的问题）。 */
async function manifestOf(source:string):Promise<Manifest>{
  const file=join(source,'package.json')
  try{return JSON.parse(await readFile(file,'utf8')) as Manifest}
  catch(error){
    if(error instanceof SyntaxError)throw new Error(`包清单不是合法 JSON：${relative(root,file)}`)
    const code=(error as {code?:string})?.code??String(error)
    throw new Error(`不是可收集的包：${relative(root,source)}（读 ${relative(root,file)} 失败：${code}）—— 自指/悬空/畸形链接请先修好环境`)
  }
}
async function collect(source:string):Promise<PackageNode|null>{
  // 自指链接（scope 目录里 `<scope>/<scope>` 这种退化条目）：没有可交付语义（写进载荷只是自环），跳过并记账。
  if(await resolvesToOwnParent(source)){skippedSelfLinksInClosure.push(relative(root,source));return null}
  source=await realpath(source);const prior=nodes.get(source);if(prior)return prior
  const manifest:Manifest=await manifestOf(source)
  // 保留标准 node_modules/<包名> 布局，原生依赖（如 sharp/libvips）的 RPATH 据此定位兄弟包。
  const destination=workspaceDestination(source)??join('.modules',`${manifest.name.replaceAll('/','+')}@${manifest.version??'0'}-${nodes.size}`,'node_modules',manifest.name)
  const node={source,destination,manifest,dependencies:new Map<string,PackageNode>()};nodes.set(source,node)
  const dependencies={...manifest.peerDependencies,...manifest.dependencies,...manifest.optionalDependencies}
  for(const name of Object.keys(dependencies).sort()){
    if(name==='electron'||builtinModules.includes(name)||name.startsWith('node:'))continue
    const optional=name in (manifest.optionalDependencies??{})||manifest.peerDependenciesMeta?.[name]?.optional===true
    let path:string
    try{path=await locate(name,source)}catch(error){if(optional){missingOptional.push({package:manifest.name,dependency:name});continue}throw error}
    node.dependencies.set(name,await requirePackage(path))
  }
  return node
}
/** 依赖路径上的必得解析：`locate()` 已确认目标有 package.json，真落到自指链接上就是"依赖真的缺了"，
 *  点名 fail-closed —— 跳过只用于 scope 枚举里那种本来就没有交付语义的退化条目。 */
async function requirePackage(source:string):Promise<PackageNode>{
  const node=await collect(source)
  if(node===null)throw new Error(`依赖解析落在自指链接上：${relative(root,source)}（它解析回自己所在的目录，那里没有 package.json）`)
  return node
}
const rootLinks=new Map<string,PackageNode>()
for(const scope of ['@deepseek-ai','@lyapunov']){
  const dir=join(root,'node_modules',scope)
  for(const item of (await readdir(dir)).sort()){
    const node=await collect(join(dir,item));if(node===null)continue   // 自指链接：collect() 已记账并跳过
    rootLinks.set(node.manifest.name,node)
  }
}
for(const item of (await readdir(join(root,'packages'))).sort()){
  const dir=join(root,'packages',item);if(!existsSync(join(dir,'package.json')))continue
  const node=await requirePackage(dir);rootLinks.set(node.manifest.name,node)
}
for(const name of Object.keys(product.dependencies??{}))rootLinks.set(name,await requirePackage(await locate(name,root)))
return { rootLinks, missingOptional, skippedSelfLinksInClosure }
}
