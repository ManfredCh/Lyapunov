// Junctions are absolute on Windows. Rebuild them only at the final install path.
import { readFileSync, mkdirSync, symlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
const root = resolve(import.meta.dirname, '../..')
function local(path) {
  const dest = resolve(root,path)
  const rel = relative(root,dest)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw Error('安装路径越界')
  return dest
}
for (const [link,target] of JSON.parse(readFileSync(local('links.json'),'utf8'))) {
  const dest = local(link)
  const src = local(target)
  mkdirSync(dirname(dest), { recursive:true })
  local(realpathSync(dirname(dest)))
  local(realpathSync(src))
  symlinkSync(src,dest,'junction')
}
// DSH 在 workspace-write 下设置完整性标签需要 WRITE_OWNER。只对刚创建的
// 本用户数据子树授权，不修改安装根、用户已有工作区或系统权限。
mkdirSync(local('userdata'))
const system = resolve(process.env.SystemRoot, 'System32')
const who = execFileSync(resolve(system, 'whoami.exe'), ['/user','/fo','csv','/nh'], { encoding:'utf8' })
const sid = who.match(/"(S-1-[0-9-]+)"\s*$/)?.[1]
if (!sid) throw Error('无法确认当前 Windows 用户')
execFileSync(resolve(system, 'icacls.exe'), [local('userdata'), '/grant', '*' + sid + ':(CI)(WO)'], {stdio:'inherit'})
for (const name of ['desktop','workspace','tmp']) mkdirSync(local('userdata/' + name))
execFileSync(local('runtime/python/python.exe'),['-I','-B','-c','import mujoco,numpy; from ompl.geometric import RRTConnect'],{stdio:'inherit'})
