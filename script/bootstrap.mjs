import {spawnSync} from "node:child_process"
import {existsSync,readFileSync,mkdirSync,lstatSync,readlinkSync} from "node:fs"
import {resolve,join,delimiter} from "node:path"
import {applyUpstreamPatches,preflightUpstreamPatches} from "./upstream-patches.mjs"
const root=resolve(import.meta.dirname,"..")
const lock=JSON.parse(readFileSync(join(root,"UPSTREAM_LOCK.json"),"utf8"))
const upstream=join(root,lock.directory)
preflightUpstreamPatches(root)
// Windows 上的 npm 全局入口和 node_modules/.bin 通常只有 .cmd。
// 在首次安装依赖前就需要运行它们，直接传 argv 给 JS 入口或 exe，不经 cmd.exe。
function tool(name){
  if(process.platform!=="win32")return [name]
  for(const dir of (process.env.PATH??"").split(delimiter).filter(Boolean)){
    const exe=join(dir,name+".exe")
    if(existsSync(exe))return [exe]
    if(!existsSync(join(dir,name+".cmd")))continue
    const pkg=join(dir,dir.endsWith(".bin")?"..":"node_modules",name,"bin")
    if(name==="bun"&&existsSync(join(pkg,"bun.exe")))return [join(pkg,"bun.exe")]
    const entry=join(pkg,name==="npm"?"npm-cli.js":"pnpm.cjs")
    if(name!=="bun"&&existsSync(entry))return [process.execPath,entry]
  }
  if(name==="npm")throw new Error("找不到 npm-cli.js，请安装 Node.js 和 npm")
  return [...tool("npm"),"exec","--yes","--package="+(name==="pnpm"?lock.upstreamPackageManager:lock.productPackageManager),"--",name]
}
function run(command,args,cwd=root){
  const result=spawnSync(command,args,{cwd,stdio:"inherit",env:{...process.env,HF_ENDPOINT:"https://hf-mirror.com",DSH_TELEMETRY_DISABLED:"1"}})
  if(result.error)throw result.error
  if(result.status!==0)throw new Error(`${command} 退出 ${result.status}`)
}
if(!existsSync(upstream)){
  mkdirSync(resolve(upstream,".."),{recursive:true})
  run("git",["clone","--no-checkout",...(process.platform==="win32"?["-c","core.autocrlf=false","-c","core.longpaths=true"]:[]),lock.repository,upstream])
  run("git",["checkout","--detach",lock.commit],upstream)
}
const current=spawnSync("git",["rev-parse","HEAD"],{cwd:upstream,encoding:"utf8"})
if(current.status!==0||current.stdout.trim()!==lock.commit)throw new Error("现有上游不是固定commit；保留现状，请检查UPSTREAM_LOCK.json")
applyUpstreamPatches(root,upstream)
// 旧任务把 `node_modules` 或 `.pnpm` 绝对软链到别的源码树时，安装/构建会悄悄复用那棵树的可变依赖
// （甚至污染旧任务）。lstat 能看见悬空链接；existsSync 会跟随失败而漏检，所以这里不能用它。
const upstreamNodeModules=join(upstream,"node_modules")
const presence=path=>{try{return lstatSync(path)}catch(error){if(error?.code==="ENOENT")return undefined;throw error}}
const rejectForeignLink=path=>{
  const target=readlinkSync(path)
  throw new Error(`UPSTREAM_NODE_MODULES_FOREIGN: ${path} 是符号链接 -> ${target}；拒绝复用旧任务/其他工作区的可变依赖。请先把 ${upstreamNodeModules} 移到本工作区外保全（不要删除其他工作区或用户数据），再重跑 bootstrap，让本工作区按锁文件独立安装。`)
}
const nodeModulesStat=presence(upstreamNodeModules)
if(nodeModulesStat?.isSymbolicLink())rejectForeignLink(upstreamNodeModules)
const upstreamPnpm=join(upstreamNodeModules,".pnpm")
const pnpmStat=presence(upstreamPnpm)
if(pnpmStat?.isSymbolicLink())rejectForeignLink(upstreamPnpm)
if(pnpmStat&&!pnpmStat.isDirectory())throw new Error(`UPSTREAM_NODE_MODULES_FOREIGN: ${upstreamPnpm} 不是目录；请先把 ${upstreamNodeModules} 移到本工作区外保全，再重跑 bootstrap 生成独立依赖。`)
// 固定版本使用其根工作区构建；先通过同代补丁与完整性校验，再更新 Host、Client 和 Web 产物。
// LYAPUNOV_PNPM_STORE_DIR 只用于把 pnpm store 固定到本工作区/受控缓存；不改变上游锁或依赖 pin。
const pnpmStore=process.env.LYAPUNOV_PNPM_STORE_DIR
if(pnpmStore)mkdirSync(pnpmStore,{recursive:true})
const [pnpm,...pnpmArgs]=tool("pnpm")
run(pnpm,[...pnpmArgs,"install","--frozen-lockfile",...(pnpmStore?["--store-dir",pnpmStore]:[])],upstream)
run(pnpm,[...pnpmArgs,"run","build:artifacts"],upstream)
const [localBun,...bunArgs]=process.env.BUN_EXECUTABLE?[process.env.BUN_EXECUTABLE]:tool("bun")
const probe=spawnSync(localBun,[...bunArgs,"--version"],{encoding:"utf8"})
const [npm,...npmArgs]=probe.status===0?[]:tool("npm")
const bun=(args,cwd=root)=>probe.status===0?run(localBun,[...bunArgs,...args],cwd):run(npm,[...npmArgs,"exec","--yes","--package="+lock.productPackageManager,"--","bun",...args],cwd)
bun(["install","--frozen-lockfile"])
bun(["run","script/link-upstream.ts","--replace-owned"])
bun(["run","script/build-plugins.ts"])
// Blender MCP 是产品**基本能力**（架构工作台的建模侧走它），所以装依赖时就该把它备好，
// 而不是等用户第一次跑 dev:architecture 才被"建筑依赖不存在"挡住。
// 但**不因它失败而中止整个 bootstrap**：它需要联网与图形会话，缺了只影响建筑工作台一条线，
// 其余能力可独立工作（合同 §6.2 的「缺引擎能力→该项 BLOCKED，其他继续」）。失败必须**响亮**。
const mcp = spawnSync(localBun, [...bunArgs,"run", "script/blender-mcp.ts"], {cwd:root,stdio:"inherit"})
if(mcp.status!==0){
  console.warn("⚠ Blender MCP 未就绪（建筑工作台的建模侧会退到批处理路径 blender_run）。")
  console.warn("  重试：bun run ensure:blender-mcp    只查状态：bun run doctor:blender-mcp")
}
console.log("DSH官方底座与产品插件构建完成。GPU、供应商和机器人验收需在独立环境执行。")
