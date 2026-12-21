// Remove only installed files and junctions. Never descend through a junction.
import { readFileSync, readdirSync, unlinkSync, rmdirSync } from 'node:fs'
import { join, resolve, relative } from 'node:path'
const root = resolve(import.meta.dirname, '../..')
const installed = new Set(JSON.parse(readFileSync(join(root,'files.json'),'utf8')))
const keep = new Set([process.execPath,import.meta.filename])
function removeInstalled(dir) {
  for (const item of readdirSync(dir,{withFileTypes:true})) {
    const path = join(dir,item.name)
    if (!installed.has(relative(root,path)) || keep.has(path)) continue
    if (item.isSymbolicLink()) {
      unlinkSync(path)
    } else if (item.isDirectory()) {
      removeInstalled(path)
      if (readdirSync(path).length === 0) rmdirSync(path)
    } else unlinkSync(path)
  }
}
removeInstalled(root)
