import { cpSync, existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'

const [payload, compiler, output] = process.argv.slice(2)
if (process.platform !== 'win32' || !payload || !compiler || !output)
  throw Error('需要 <stage> <makensis.exe> <setup.exe>')
const root = resolve(payload)
const archive = root + '.tar.zst'
if (existsSync(output) || existsSync(join(root,'userdata'))) throw Error('输出已存在或安装目录已使用')
if (existsSync(join(root,'runtime/electron/electron.exe')))
  renameSync(join(root,'runtime/electron/electron.exe'),join(root,'runtime/electron/Lyapunov.exe'))
cpSync(join(import.meta.dirname,'uninstall.mjs'),join(root,'distribution/windows/uninstall.mjs'))
const entries = new Set(readdirSync(root, {recursive:true}))
for (const item of entries) {
  if (/(^|[\\/])(\.env(\..*)?|\.npmrc|\.git|\.runtime|__pycache__|userdata)$/i.test(item)) throw Error('非发布文件 ' + item)
}
for (const [link] of JSON.parse(readFileSync(join(root,'links.json'),'utf8'))) {
  for (let p = link; p !== '.'; p = dirname(p)) entries.add(p)
}
writeFileSync(join(root,'files.json'),JSON.stringify([...entries]))
execFileSync(join(process.env.SystemRoot,'System32/tar.exe'),['--zstd','-cf',archive,'-C',root,'.'],{stdio:'inherit'})
execFileSync(resolve(compiler),['/INPUTCHARSET','UTF8','/DPAYLOAD='+archive,'/DOUTPUT='+resolve(output),join(import.meta.dirname,'setup.nsi')],{stdio:'inherit'})
