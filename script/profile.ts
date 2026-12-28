import {prepareGuestModelProfile} from './guest-profile.ts'
import { appendFile, lstat, mkdir, readFile, readdir, readlink, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"
import {existsSync,readFileSync,realpathSync} from "node:fs"
import { runtimePaths, ensureWorkspaceMapping, RUNTIME_ENV, LEGACY_RUNTIME_ENV, FASTGS_RUNTIME_ENV_KEYS, readRuntimeEnv, RUNTIME_NAME, type RunMode } from "../packages/lyapunov-product-bundle/src/runtime-paths.ts"
import { SDK_PYTHON_ENV } from "../packages/lyapunov-product-bundle/src/sdk-python.mjs"
import { IMAGE_DEVELOPER_ENV_KEYS } from "../packages/generate-image/src/provider.ts"
import { TRIPO_DEVELOPER_ENV_KEYS } from "../packages/generate-tripo/src/provider.ts"
import { MESHY_DEVELOPER_ENV_KEYS } from "../packages/generate-meshy/src/provider.ts"
import { HUNYUAN_DEVELOPER_ENV_KEYS } from "../packages/generate-hunyuan/src/provider.ts"
import { MARBLE_DEVELOPER_ENV_KEYS } from "../packages/generate-marble/src/provider.ts"
import { HUMAN_AVATAR_ROOT_ENV, SOMA_MODEL_DIR_ENV, SOMA_PYTHON_ENV } from "../packages/human-crowd/src/env.ts"
import type {VerifiedAccount} from "../packages/lyapunov-product-bundle/src/account/formal.ts"
import {linkProductPackage,reconcileProductPackageLinks} from './product-link.ts'
import {migrateLegacyProfile,type LegacyProfileMigration} from './profile-migration.ts'
import {migrateRuntimeLayout} from './migrate-workspace-layout.ts'
import {createRuntimeResolution, loadProfileDirectory, type RuntimeResolution} from '@deepseek-ai/dsh-app-boot'

function productRoot(){
  let directory=resolve(readRuntimeEnv(process.env,"productRoot")??import.meta.dirname)
  while(!existsSync(join(directory,"UPSTREAM_LOCK.json"))){
    const parent=dirname(directory)
    if(parent===directory)throw new Error("找不到LyapunovDSH安装根目录")
    directory=parent
  }
  return directory
}
export const PRODUCT_ROOT = productRoot()
export const UPSTREAM = resolve(PRODUCT_ROOT, JSON.parse(readFileSync(join(PRODUCT_ROOT, "UPSTREAM_LOCK.json"), "utf8")).directory)
export const DSH_BIN = join(UPSTREAM, "apps/cli/lib/bin.js")

/**
 * 为一次 Host 实验解析运行根目录。
 *
 * 默认 Host 继续使用原有持久路径；实验调用方显式指定 runtimeRoot 或 hostId，
 * 让 DSH_HOME、Scene 和插件目录一起隔离。端口只决定监听地址，不参与数据身份。
 */
export function hostRuntimeRoot(input: { engine?: string; runtimeRoot?: string; hostId?: string }) {
  if (input.runtimeRoot) return resolve(input.runtimeRoot)
  if (input.hostId !== undefined) {
    const id = input.hostId.trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new Error("Host ID 必须以字母或数字开头，只能包含字母、数字、点、下划线和连字符")
    return join(PRODUCT_ROOT, ".runtime/hosts", id)
  }
  return input.engine === "benchmark" ? join(PRODUCT_ROOT, ".runtime/product-benchmark") : undefined
}

/* ---------------------------------------------------------------------------------------------------
 * 托管链接切换的播报 + **归属普查**
 *
 * 事故与修复（`bugfixHistory/RELEASE-UPGRADE-20260926.md` §7、`RUNTIME-PATCH-LINK-AUDIT-20260926.md`）：
 * `reconcileProductPackageLinks()` 一直返回 `{updated,removed}`，唯一调用点把它丢掉了 ⇒ 已退场旧安装
 * 对同一运行根启动时静默改指、exit 0、无告警。
 *
 * 修复落地后由验收队实测（`bugfixHistory/VERIFY-RUNTIME-PATCH-LINKS-20260926.md` §4/§5）指出：那次现场
 * 的 **317 条**里只有 **33 条改指 + 4 条清理**流经本函数，其余 **284 条**由上游 DSH 自己的 profile
 * fallback linker（`$DSH_HOME/profiles/node_modules` 那面依赖镜像）改指，本产品一个字没碰。
 * ⇒ 只打"本次改指了 33 条"，会被读成"这次一共就动了 33 条"。
 *
 * 所以本节的输出分两层，**层与层之间不混算**：
 *  · 本函数管辖的改动：`{updated,removed}` 逐条点名（唯一的"改了什么"真值）；
 *  · 不归本函数的范围：同级目录的**当前归属普查**——只数"现在指向谁"，**不声称谁在什么时候改的**
 *    （那发生在别的进程里，本函数没有观测点）。
 * 认不出归属的目标一律记"归属未识别"，不猜一个安装根。
 * ------------------------------------------------------------------------------------------------- */

/** `reconcileProductPackageLinks()` 的改动清单：`updated`＝本次被改指到**当前安装**的包名，`removed`＝当前安装不再提供的槽位。 */
export type ProductLinkSwitchReport={updated:string[];removed:string[]}

/** 一次链接切换的播报内容。0 改动（且不归本函数的那些也没指向别处）时 `lines` 为**空数组**（不制造噪声），`audit` 同时缺省。 */
export type ProductLinkSwitchNotice={lines:string[];audit?:string}

/** 改动审计文件名：与 `script/product-link.ts` 的 `lyapunov-link-recovery.jsonl` 同目录、同 JSONL 形状。 */
export const PRODUCT_LINK_SWITCH_AUDIT="lyapunov-link-switch.jsonl"

/** 一个目录下**软链**的归属普查。只读、只报告：不判定所有权、不改任何链接、不声称改动来源。 */
export type ModuleLinkScopeCensus={directory:string;total:number;currentInstall:number;otherInstall:number;otherRoots:string[]}

/** 播报里的范围说明：`inScope`＝本函数管辖的 Profile 槽位目录；`outOfScope`＝不归本函数的同级目录。 */
export type ProductLinkSwitchScope={inScope?:ModuleLinkScopeCensus;outOfScope?:ModuleLinkScopeCensus}

/**
 * 从一个链接目标文本认出"它属于哪个安装根"。
 * 只认本产品真实存在的两种形状（`<根>/.upstream/**`、`<根>/packages/**`）；认不出返回空串
 * ——**宁可说"归属未识别"，也不猜一个根**。
 */
export function installRootOfLinkTarget(target:string):string{
 const value=resolve(target)
 const upstream=value.indexOf(`${sep}.upstream${sep}`)
 if(upstream>0)return value.slice(0,upstream)
 const packages=value.lastIndexOf(`${sep}packages${sep}`)
 if(packages>0)return value.slice(0,packages)
 return ""
}

/**
 * 普查一个 `node_modules` 目录（自身 + 一层 `@scope`，与产品自己的枚举口径一致：不沿符号链接递归）里的软链，
 * 按"指向本次安装 / 指向别处"归类。
 *
 * **这是归属读数，不是改动读数。** 归本函数的槽位切换由 `reconcileAndReportProductLinks()` 的
 * `{updated,removed}` 逐条给出；同级目录（`<DSH_HOME>/profiles/node_modules`）由上游 DSH 的
 * 原生 RuntimeResolution 维护，那里**发生了什么本函数观测不到**，所以只报范围与当前归属、不报改动。
 */
export async function censusModuleLinkScope(input:{directory:string;installRoot:string}):Promise<ModuleLinkScopeCensus|undefined>{
 const roots=new Set<string>()
 roots.add(resolve(input.installRoot))
 try{roots.add(realpathSync(input.installRoot))}catch{}
 let entries:string[]
 try{entries=await readdir(input.directory)}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw error}
 let total=0,currentInstall=0
 const others=new Map<string,number>()
 const inspect=async(path:string)=>{
  let previous:string
  try{previous=await readlink(path)}catch{return}
  const target=resolve(dirname(path),previous)
  total++
  if([...roots].some(root=>target===root||target.startsWith(root+sep))){currentInstall++;return}
  const owner=installRootOfLinkTarget(target)
  others.set(owner,(others.get(owner)??0)+1)
 }
 for(const name of entries){
  const path=join(input.directory,name)
  let info
  try{info=await lstat(path)}catch{continue}
  if(info.isSymbolicLink()){await inspect(path);continue}
  if(!info.isDirectory()||!name.startsWith("@"))continue
  let children:string[]
  try{children=await readdir(path)}catch{continue}
  for(const child of children){
   const childPath=join(path,child)
   try{if(!(await lstat(childPath)).isSymbolicLink())continue}catch{continue}
   await inspect(childPath)
  }
 }
 const otherRoots=[...others.entries()]
  .sort((left,right)=>right[1]-left[1]||left[0].localeCompare(right[0]))
  .map(([root,count])=>root?`${root}（${count} 条）`:`归属未识别（${count} 条）`)
 return {directory:input.directory,total,currentInstall,otherInstall:total-currentInstall,otherRoots}
}

/** RC2 使用原生 RuntimeResolution；旧共享镜像只保留归属读数，不再改写链接。 */
export type InstallationMirrorReport={directory:string;switched:string[];currentInstall:number;otherInstall:number;otherRoots:string[];resolution?:RuntimeResolution;error?:string}

/** 旧共享镜像的诊断文件；记录原生解析表和物理归属，不记录虚构的切换。 */
export const INSTALLATION_MIRROR_AUDIT="lyapunov-installation-mirror.jsonl"

/** 枚举一个 `node_modules` 目录（自身 + 一层 `@scope`，不沿符号链接递归）里每个软链的解析后目标。 */
export async function moduleLinkTargets(directory:string):Promise<Map<string,string>>{
 const targets=new Map<string,string>()
 let entries:string[]
 try{entries=await readdir(directory)}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return targets;throw error}
 const inspect=async(path:string,name:string)=>{
  let previous:string
  try{previous=await readlink(path)}catch{return}
  targets.set(name,resolve(dirname(path),previous))
 }
 for(const name of entries){
  const path=join(directory,name)
  let info
  try{info=await lstat(path)}catch{continue}
  if(info.isSymbolicLink()){await inspect(path,name);continue}
  if(!info.isDirectory()||!name.startsWith("@"))continue
  let children:string[]
  try{children=await readdir(path)}catch{continue}
  for(const child of children){
   const childPath=join(path,child)
   try{if(!(await lstat(childPath)).isSymbolicLink())continue}catch{continue}
   await inspect(childPath,`${name}/${child}`)
  }
 }
 return targets
}

/**
 * 用 RC2 原生 Profile 与安装解析表读取当前模块归属，不维护共享 fallback 文件。
 * 旧镜像不存在时不制造诊断；存在时保留所有旧链接及用户目录，实际运行由原生 launcher 安装解析表。
 */
export async function reconcileAndReportInstallationMirror(input:{
 profileDirectory:string;productRoot:string;installAnchor:string;home?:string;
 resolveModules?:typeof createRuntimeResolution;
 census?:typeof censusModuleLinkScope;
 targets?:typeof moduleLinkTargets;
 log?:(line:string)=>void;
 audit?:(line:string)=>Promise<void>;
}):Promise<InstallationMirrorReport|undefined>{
 const home=input.home??dirname(dirname(input.profileDirectory))
 const directory=join(home,"profiles","node_modules")
 let info
 try{info=await lstat(directory)}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw error}
 if(!info.isDirectory())return undefined
 const log=input.log??((line:string)=>{console.log(line)})
 const census=input.census??censusModuleLinkScope
 let resolution:RuntimeResolution|undefined,error:string|undefined
 if(existsSync(input.installAnchor)){
  try{
   const profile=loadProfileDirectory('lyapunov',input.profileDirectory,input.installAnchor,{userLayer:false})
   resolution=await (input.resolveModules??createRuntimeResolution)({installAnchor:input.installAnchor,home,profile})
  }catch(cause){error=String(cause instanceof Error?cause.message:cause)}
 }else error=`当前安装锚点不存在：${input.installAnchor}`
 const post=await census({directory,installRoot:input.productRoot})
 const report:InstallationMirrorReport={directory,switched:[],currentInstall:post?.currentInstall??0,otherInstall:post?.otherInstall??0,otherRoots:post?.otherRoots??[],...(resolution===undefined?{}:{resolution}),...(error===undefined?{}:{error})}
 if(report.otherInstall||error){
  log(resolution
   ? `RC2 原生模块解析已读取当前安装：${resolution.entries.length} 个包；旧共享镜像保留 ${report.otherInstall} 条其他归属链接，不参与本次安装映射（${directory}）`
   : `RC2 原生模块解析未完成（${directory}）：${error??'未取得解析表'}；旧共享镜像与用户目录保持原样`)
  const record=JSON.stringify({time:new Date().toISOString(),directory,productRoot:resolve(input.productRoot),switched:[],currentInstall:report.currentInstall,otherInstall:report.otherInstall,otherRoots:report.otherRoots,...(resolution===undefined?{}:{resolution}),...(error===undefined?{}:{error})})+"\n"
  const write=input.audit??(async(line:string)=>{await appendFile(join(home,"profiles",INSTALLATION_MIRROR_AUDIT),line)})
  try{await write(record)}catch(cause){log(`  审计记录追加失败：${String(cause instanceof Error?cause.message:cause)}`)}
 }
 return report
}

/**
 * 把一次托管链接切换的改动清单变成**可见输出**（纯函数，便于用替身断言）。
 *
 * `scope.inScope` 让读者知道"这 N 条"数的是哪个目录；`scope.outOfScope` 把**不归本函数**的那部分
 * 如实说出来并给出当前归属 —— 这样"本次改指了 N 条"不会被读成"这次一共就动了 N 条"。
 * 不归本函数的部分**只报范围与当前归属**；它由 owner 在本次启动的归并里改指，改动计数由
 * `reconcileAndReportInstallationMirror` 单独播报（本函数不自行判定它的归属）。
 */
export function productLinkSwitchNotice(input:{profileDirectory:string;productRoot:string;updated:readonly string[];removed:readonly string[];scope?:ProductLinkSwitchScope;source?:string},now:Date=new Date()):ProductLinkSwitchNotice{
 const {profileDirectory,productRoot,updated,removed,scope,source}=input
 const changed=updated.length+removed.length
 const outOfScope=scope?.outOfScope
 const foreign=outOfScope?.otherInstall??0
 // 0 改动且不归本函数的那些也没指向别处 ⇒ 一个字都不打（幂等启动不制造噪声）。
 if(!changed&&!foreign)return {lines:[]}
 const lines=changed?[
  `托管链接切换（Profile：${profileDirectory}；当前安装：${productRoot}）：本次切换改指了 ${updated.length} 条托管链接${removed.length?`，并清理了 ${removed.length} 条当前安装不再提供的槽位`:""}`,
  ...updated.map(name=>`  改指 → 当前安装：${name}`),
  ...removed.map(name=>`  清理 → 当前安装不再提供：${name}`),
 ]:[
  `托管链接归属（Profile：${profileDirectory}；当前安装：${productRoot}）：本次切换 0 改动，但 Profile 同级目录仍有链接不归本函数`,
 ]
 const inScope=scope?.inScope
 if(changed&&inScope?.total)lines.push(`  范围：本函数只管辖 Profile 自己的 node_modules 下由本次安装提供的托管槽位（本次改指 ${updated.length} 条、清理 ${removed.length} 条；该目录现有软链 ${inScope.total} 条，其中 ${inScope.currentInstall} 条指向本次安装）`)
 if(outOfScope?.total){
  lines.push(`  不归本函数：同级目录 ${outOfScope.directory} 另有 ${outOfScope.total} 条链接（旧共享镜像；RC2 原生 RuntimeResolution 使用独立安装映射）；本函数只报告物理归属，不改写这些链接`)
  if(outOfScope.otherInstall)lines.push(`    这 ${outOfScope.total} 条里有 ${outOfScope.otherInstall} 条当前指向的不是本次安装：${outOfScope.otherRoots.join("、")}`)
  const visible=inScope?.total??updated.length
  lines.push(`  ⇒ 本次可见的托管链接共 ${visible+outOfScope.total} 条 ＝ 本函数管辖 ${visible} 条 ＋ 不归本函数 ${outOfScope.total} 条；「本次改指 ${updated.length} 条」不是这个数`)
 }
 const audit=changed?JSON.stringify({time:now.toISOString(),profileDirectory,productRoot,updated:[...updated],removed:[...removed],source:source??"reconcile"})+"\n":undefined
 return {lines,...(audit?{audit}:{})}
}

/** 播报 + 落审计（`productLinkSwitchNotice` 的唯一 I/O 出口）。审计写失败**不回滚、不抛错**，但也不静默。 */
async function emitProductLinkSwitchNotice(input:{notice:ProductLinkSwitchNotice;profileDirectory:string;log?:(line:string)=>void}):Promise<void>{
 if(!input.notice.lines.length)return
 const log=input.log??((line:string)=>{console.log(line)})
 for(const line of input.notice.lines)log(line)
 if(!input.notice.audit)return
 const auditPath=join(input.profileDirectory,PRODUCT_LINK_SWITCH_AUDIT)
 try{await appendFile(auditPath,input.notice.audit)}
 catch(error){log(`  审计记录追加失败（切换已完成，结果不受影响）：${auditPath} —— ${String((error as Error)?.message??error)}`)}
}

/** 两处范围一起普查：本函数管辖的 Profile 槽位目录 + 不归本函数的同级目录。 */
async function productLinkScopes(input:{profileDirectory:string;productRoot:string;census?:typeof censusModuleLinkScope;withOutOfScope?:boolean}):Promise<ProductLinkSwitchScope>{
 const census=input.census??censusModuleLinkScope
 const inScope=await census({directory:join(input.profileDirectory,"node_modules"),installRoot:input.productRoot})
 if(input.withOutOfScope===false)return {inScope}
 return {inScope,outOfScope:await census({directory:join(dirname(input.profileDirectory),"node_modules"),installRoot:input.productRoot})}
}

/**
 * 先消费产品托管槽位的真实改动，再读取 RC2 原生安装解析表与旧共享镜像归属。
 * 只有 reconcileProductPackageLinks 管辖的槽位改动计入切换；RuntimeResolution 不写旧共享链接。
 */
export async function reconcileAndReportProductLinks(input:{profileDirectory:string;productRoot:string;installAnchor:string;overlayPaths?:readonly string[];reconcile?:typeof reconcileProductPackageLinks;census?:typeof censusModuleLinkScope;mirrorResolve?:typeof createRuntimeResolution;mirrorTargets?:typeof moduleLinkTargets;log?:(line:string)=>void}):Promise<ProductLinkSwitchReport>{
 const report=await (input.reconcile??reconcileProductPackageLinks)({profileDirectory:input.profileDirectory,productRoot:input.productRoot,installAnchor:input.installAnchor,overlayPaths:input.overlayPaths})
 await reconcileAndReportInstallationMirror({profileDirectory:input.profileDirectory,productRoot:input.productRoot,installAnchor:input.installAnchor,resolveModules:input.mirrorResolve,census:input.census,targets:input.mirrorTargets,log:input.log})
 const scope=await productLinkScopes(input)
 const notice=productLinkSwitchNotice({profileDirectory:input.profileDirectory,productRoot:input.productRoot,updated:report.updated,removed:report.removed,scope,source:"reconcile"})
 await emitProductLinkSwitchNotice({notice,profileDirectory:input.profileDirectory,log:input.log})
 return report
}

/**
 * 预切换 Profile 的 `@lyapunov/product-bundle` 槽位并**播报**（`prepareProfile()` 走这里）。
 *
 * 为什么必须在这里播报：这一步发生在 `runtimePatch()` 的 `reconcileProductPackageLinks()` **之前**，
 * 等 reconcile 再跑时该槽位已经"无改动" ⇒ 只做预切换不播报，就等于这个槽位**永远报不出来**。
 * （验收队 2026-09-27 定位：`VERIFY-RUNTIME-PATCH-LINKS-20260926.md` §7.2 B3，属修复自己留的空洞。）
 * `link`/`census`/`log` 只用于测试注入替身；本函数不改切换语义。
 */
export async function linkProductBundleSlot(input:{profileDirectory:string;productRoot:string;link?:typeof linkProductPackage;census?:typeof censusModuleLinkScope;log?:(line:string)=>void}):Promise<{updated:boolean}>{
 const result=await (input.link??linkProductPackage)(input.profileDirectory,"@lyapunov/product-bundle",join(input.productRoot,"packages/lyapunov-product-bundle"))
 // 只在本步真的改了东西时出声；"不归本函数"的那半由紧随其后的 reconcile 播报一次，不在这里重复。
 if(!result.updated)return result
 const scope=await productLinkScopes({profileDirectory:input.profileDirectory,productRoot:input.productRoot,census:input.census,withOutOfScope:false})
 const notice=productLinkSwitchNotice({profileDirectory:input.profileDirectory,productRoot:input.productRoot,updated:["@lyapunov/product-bundle"],removed:[],scope,source:"prepareProfile"})
 await emitProductLinkSwitchNotice({notice,profileDirectory:input.profileDirectory,log:input.log})
 return result
}

/**
 * 旧 Profile 迁移并**播报**结果（`prepareProfile()` 走这里）。
 *
 * 迁移报告以前被整个丢掉 —— 而同一函数体上方几行的"存储分治迁移"是播报的（`:50-53`），
 * 同一处代码一半播报一半不播报：旧 profile 静默链了哪些依赖、缺了哪些依赖，无人可见。
 * 只报"本次真的迁移了"（`status==='migrated'`）这一次；已迁移过的重启不再重复打印。
 */
export async function migrateLegacyProfileAndReport(input:{dshHome:string;mode:Exclude<RunMode,"local"|"guest">;surface:"web"|"sdk"|"headless"|"acp";targetDir:string;canonicalManifest?:Record<string,unknown>;migrate?:typeof migrateLegacyProfile;log?:(line:string)=>void}):Promise<LegacyProfileMigration>{
 const migration=await (input.migrate??migrateLegacyProfile)({dshHome:input.dshHome,mode:input.mode,surface:input.surface,targetDir:input.targetDir,canonicalManifest:input.canonicalManifest})
 if(migration.status==="migrated"){
  const log=input.log??((line:string)=>{console.log(line)})
  log(`旧 Profile 迁移（${migration.sourceProfile} → ${migration.targetProfile}）：链接依赖 ${migration.linkedDependencies.length} 条、缺失依赖 ${migration.missingDependencies.length} 条`)
  for(const name of migration.linkedDependencies)log(`  已链接 → 本次安装：${name}`)
  for(const name of migration.missingDependencies)log(`  缺失（未链接）：${name}`)
 }
 return migration
}

/** 初始化私有 Profile；用户后续写入的 Profile/settings 不被重复覆盖。 */
export async function prepareProfile(options: {mode: RunMode; surface: "web" | "sdk" | "headless" | "acp"; runtimeRoot?: string; accountId?: string; log?:(line:string)=>void}) {
  const log=options.log??((line:string)=>{console.log(line)})
  const paths=runtimePaths({root: options.runtimeRoot ?? join(PRODUCT_ROOT,".runtime/product"), mode:options.mode, accountId:options.accountId, production:process.env.NODE_ENV==="production"})
  // 存储分治迁移：旧单根 scene/ 存在时自动搬到 worlds/cache/catalog 并改写绝对路径引用。
  // 幂等且不覆盖冲突项；用户内容有残留时保留旧目录并打印，不静默删除。
  const migration=await migrateRuntimeLayout(paths,{productRoot:PRODUCT_ROOT})
  if(migration.moved.length||migration.merged.length||migration.rewrote.length||migration.conflicts.length){
    log(`存储分治迁移：移动 ${migration.moved.length}、合并 ${migration.merged.length}、冲突 ${migration.conflicts.length}、改写引用 ${migration.rewrote.length}`)
    for(const item of migration.conflicts)log(`  冲突（未覆盖）：${item}`)
    for(const item of migration.leftovers)log(`  旧目录残留（原样保留）：${item}`)
  }
  // 工作文件夹映射：三类域与缓存映射进 <workspaceRoot>，产品根 workspace 指向活动工作区；
  // 只建/修软链、不接管同名真实目录（三个入口共用同一实现）。
  // 只有规范运行根（父目录名 = 运行模式，如 .runtime/developer/developer）才认领
  // <产品根>/workspace 这个人类入口；验证/临时根不抢（否则一次验收就把入口指到临时目录）。
  const canonicalEntry=basename(dirname(paths.root))===options.mode
  await ensureWorkspaceMapping({productRoot:PRODUCT_ROOT,workspaceRoot:paths.workspaceRoot,paths,claimProductEntry:canonicalEntry})
  const profile=`${RUNTIME_NAME}-${options.mode}-${options.surface}`
  const dir=join(paths.dshHome,"profiles",profile)
  await mkdir(dir,{recursive:true})
  await mkdir(paths.workspaceRoot,{recursive:true})
  const manifest={name:`${profile}-profile`,private:true,type:"module",dsh:{profile:{bundles:["@deepseek-ai/dsh-base",`@deepseek-ai/dsh-${options.surface==="web"?"web-app":options.surface==="sdk"?"sdk-app":options.surface==="acp"?"acp-app":"headless"}`,"@lyapunov/product-bundle"],patchReload:"startup"}}}
  if(options.mode!=="local"&&options.mode!=="guest")await migrateLegacyProfileAndReport({dshHome:paths.dshHome,mode:options.mode,surface:options.surface,targetDir:dir,canonicalManifest:manifest,log})
  try {await writeFile(join(dir,"package.json"),JSON.stringify(manifest,null,2)+"\n",{flag:"wx"})} catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e}
  // 预切换的槽位必须在这里就报出来：reconcile 再跑时它已"无改动"（见 `linkProductBundleSlot`）。
  await linkProductBundleSlot({profileDirectory:dir,productRoot:PRODUCT_ROOT,log})
  if(options.mode==="guest")await prepareGuestModelProfile(dir)
  else try{await writeFile(join(dir,"cordis.patch.yml"),"[]\n",{flag:"wx"})}catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e}
  return {paths,profile,dir}
}

/** 凭据只供对应后端使用；不读正式账号存储。 */
export async function backendEnvironment(mode:RunMode, paths:ReturnType<typeof runtimePaths>, options:{account?:VerifiedAccount;parent?:NodeJS.ProcessEnv;isolated?:boolean}={}) {
  const parent=options.parent??process.env
  const permitted=["PATH","HOME","USER","LOGNAME","SHELL","LANG","LC_ALL","TZ","TMPDIR","DISPLAY","WAYLAND_DISPLAY","XAUTHORITY","AT_SPI_BUS_ADDRESS","XDG_SESSION_TYPE","XDG_CURRENT_DESKTOP","XDG_SESSION_DESKTOP","DESKTOP_SESSION","NIRI_SOCKET","SWAYSOCK","HYPRLAND_INSTANCE_SIGNATURE","I3SOCK","YDOTOOL_SOCKET","XDG_RUNTIME_DIR","DBUS_SESSION_BUS_ADDRESS","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","NO_PROXY","http_proxy","https_proxy","all_proxy","no_proxy","SystemRoot","WINDIR","APPDATA","LOCALAPPDATA","USERPROFILE","COMSPEC","PATHEXT"]
  const inherited=mode!=="developer"||options.isolated?Object.fromEntries(permitted.filter(k=>parent[k]!==undefined).map(k=>[k,parent[k]])):{...parent}
  const env:NodeJS.ProcessEnv={...inherited,DSH_HOME:paths.dshHome,DSH_AGENTS_HOME:join(paths.root,"agents-home"),DSH_TELEMETRY_DISABLED:"1",HF_ENDPOINT:"https://hf-mirror.com",[RUNTIME_ENV.sceneRoot]:paths.sceneRoot,[RUNTIME_ENV.pluginRoot]:paths.pluginRoot,[RUNTIME_ENV.mode]:mode}
  // 显式传入的离线 VLA 处理器目录只用于本机推理，不继承用户的 Hub 密钥。
  if(parent.LYAPUNOV_HF_HOME?.trim())env.LYAPUNOV_HF_HOME=parent.LYAPUNOV_HF_HOME
  // 仅请求原portal记忆正常授予；原服务仍需一次用户许可，显式0与原entry env优先。
  env.COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP=parent.COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP??"1"
  if(mode==="guest"){env.DSH_ENV_FILES="disabled";env.DSH_PERMISSION_MODE="workspace-write"}
  // 用户级技能根(~/.agents/skills)不属于产品;钉到运行根私有目录,产品技能只经显式 customSkillDirs 装配。
  const agentsHome=join(paths.root,"agents-home")
  await mkdir(agentsHome,{recursive:true})
  for(const key of Object.values(LEGACY_RUNTIME_ENV)) delete env[key]
  delete env[RUNTIME_ENV.accountToken]
  delete env[RUNTIME_ENV.accountSessionFile]
  // 管理员仅继承当前原生直连端点；认证 Cookie、密码与其他父进程凭据不进入 Host。
  if(mode==="developer"&&options.isolated&&parent.DEEPSEEK_BASE_URL)env.DEEPSEEK_BASE_URL=parent.DEEPSEEK_BASE_URL
  // 开发直连的**图像 / Tripo / Hunyuan / Marble 供应商配置**同样只从宿主环境来，而隔离启动会清掉父进程环境（终端 `script/terminal.ts`
  // 与管理员 Web Host `script/host.ts` 都走 isolated）。它不能改走 Profile 补丁 YAML——那是普通可读文件，
  // 等于把 key 落盘。所以按插件**声明过**的那几个键名逐个搬运（`IMAGE_DEVELOPER_ENV_KEYS` +
  // `TRIPO_DEVELOPER_ENV_KEYS` + `HUNYUAN_DEVELOPER_ENV_KEYS` + `MARBLE_DEVELOPER_ENV_KEYS`，分别与
  // packages/generate-image/src/provider.ts、packages/generate-tripo/src/provider.ts、
  // packages/generate-hunyuan/src/provider.ts、packages/generate-marble/src/provider.ts 的读取处一一对应；
  // 四份清单互有交集，按名字去重后各搬一次），
  // **不是**把父进程环境整体透传：清单外的任何变量（含 HOME/XDG 与其它凭据）继续按隔离规则处理。
  // 正式模式永不搬运（上面的 inherited 分支已经把它挡在外面）：那条路由经中央账户网关，供应商 key 只在服务端。
  if(mode==="developer"&&options.isolated)for(const key of new Set<string>([...IMAGE_DEVELOPER_ENV_KEYS,...TRIPO_DEVELOPER_ENV_KEYS,...MESHY_DEVELOPER_ENV_KEYS,...HUNYUAN_DEVELOPER_ENV_KEYS,...MARBLE_DEVELOPER_ENV_KEYS]))if(parent[key]!==undefined)env[key]=parent[key]
  // 本地工具的目录/解释器覆盖在正式、开发入口均有效；逐键搬运明确登记的路径配置。
  // HUMAN_AVATAR_ROOT_ENV 同属本地路径配置（人群外观目录覆盖，读处在 rocketbox-catalog.ts），三种模式同样逐键搬运。
  for(const key of [...FASTGS_RUNTIME_ENV_KEYS,HUMAN_AVATAR_ROOT_ENV,SOMA_MODEL_DIR_ENV,SOMA_PYTHON_ENV])if(parent[key]!==undefined)env[key]=parent[key]
  // Profile 在父进程已按这三条规范 SDK 路径生成；子 Host 的设置页/Provider 再读时必须是同一份。
  // 只转发明确登记的解释器路径，formal/local 其余父环境和模型密钥仍受上面的有界白名单约束。
  if(parent[RUNTIME_ENV.policyPython]!==undefined)env[RUNTIME_ENV.policyPython]=parent[RUNTIME_ENV.policyPython]
  for(const key of [RUNTIME_ENV.usdPython,RUNTIME_ENV.labExportPython,RUNTIME_ENV.capturePython,RUNTIME_ENV.offlineUsdPython,RUNTIME_ENV.roboticsLabPython,RUNTIME_ENV.playgroundPython,RUNTIME_ENV.labMimicPython,RUNTIME_ENV.labSourceRoot,RUNTIME_ENV.simfoundryPython,RUNTIME_ENV.simfoundryRoot,...Object.values(SDK_PYTHON_ENV)]){
    const path=parent[key]?.trim()
    if(path)env[key]=path
    else delete env[key]
  }
  // 仅接受显式配置的本机 S1 服务。只转发文件位置，不读取或扩散密钥内容。
  {
    const {s1Url, s1Model, s1KeyFile}=RUNTIME_ENV
    const url=parent[s1Url], model=parent[s1Model], file=parent[s1KeyFile]
    const port=url?.match(/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/v1(?:\/chat\/completions)?\/?$/)?.[1]
    for(const k of [s1Url,s1Model,s1KeyFile])delete env[k]
    if(url&&port&&Number(port)<=65535&&model&&/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(model)
       &&file&&isAbsolute(file)&&!/[\u0000-\u001f]/.test(file)){
      env[s1Url]=url
      env[s1Model]=model
      env[s1KeyFile]=file
    }
  }
  // 人体 CUDA 是用户显式开关（install-provider mujoco --human-cuda 后在入口环境设置）；
  // 只转发合法值 cpu/cuda:0，非法值不进 Host，Provider 侧 resolveHumanComputeDevice 兜底校验。
  {
    const device=parent[RUNTIME_ENV.humanComputeDevice]?.trim()
    if(device==="cpu"||device==="cuda:0")env[RUNTIME_ENV.humanComputeDevice]=device
    else delete env[RUNTIME_ENV.humanComputeDevice]
  }
  if(mode==="developer"&&!env.DEEPSEEK_API_KEY){
    const file=readRuntimeEnv(parent,"developerAuthFile") ?? join(PRODUCT_ROOT,".runtime/session-secrets/deepseek-auth.json")
    try{const auth=JSON.parse(await readFile(file,"utf8"));if(auth.deepseek?.type==="api"&&typeof auth.deepseek.key==="string")env.DEEPSEEK_API_KEY=auth.deepseek.key}catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e}
  }
  if(mode==="formal"&&!options.account)throw new Error("AUTH_REQUIRED: 正式后端只接受已验证的账户会话")
  if(mode!=="developer"||options.isolated){
    // 正式和管理员 Host 不得通过 HOME/XDG 读取其他 Profile 的本地配置。
    // 保留 XDG_RUNTIME_DIR/DBus 等桌面会话通道，但把持久配置、缓存、状态和临时文件
    // 固定到各自私有目录；普通开发模式继续沿用用户开发环境。
    const privateRoot=join(paths.root,"private")
    await Promise.all([
      mkdir(privateRoot,{recursive:true}),
      mkdir(join(privateRoot,"config"),{recursive:true}),
      mkdir(join(privateRoot,"data"),{recursive:true}),
      mkdir(join(privateRoot,"cache"),{recursive:true}),
      mkdir(join(privateRoot,"state"),{recursive:true}),
      mkdir(join(privateRoot,"tmp"),{recursive:true}),
    ])
    env.HOME=privateRoot
    env.XDG_CONFIG_HOME=join(privateRoot,"config")
    env.XDG_DATA_HOME=join(privateRoot,"data")
    env.XDG_CACHE_HOME=join(privateRoot,"cache")
    env.XDG_STATE_HOME=join(privateRoot,"state")
    env.TMPDIR=join(privateRoot,"tmp")
    if(mode==="guest"){env.USERPROFILE=privateRoot;env.APPDATA=join(privateRoot,"config");env.LOCALAPPDATA=join(privateRoot,"data")}
  }
  if(mode==="formal"){
    env[RUNTIME_ENV.accountToken]=options.account!.token
    env[RUNTIME_ENV.apiUrl]=options.account!.apiUrl
  }
  return env
}
