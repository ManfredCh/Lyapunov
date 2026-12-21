import {randomUUID} from "node:crypto"
import {readlink,rename,rm,symlink,unlink} from "node:fs/promises"

// 调用方先检查安装归属。Windows 不能用 rename 覆盖目录联接，先保留旧联接，
// 新建失败时恢复它。symlink 不会覆盖并发创建的目录或链接。
export async function replaceDirectoryLink(link:string,target:string,previous:string,conflict:string){
  const temporary=link+".lyapunov-"+randomUUID()
  if(process.platform==="win32"){
    if(await readlink(link)!==previous)throw new Error(conflict)
    await rename(link,temporary)
    try{
      if(await readlink(temporary)!==previous)throw new Error(conflict)
      await symlink(target,link,"junction")
    }catch(error){
      try{await rename(temporary,link)}
      catch(restore){throw new AggregateError([error,restore],conflict+"；旧链接保留在 "+temporary)}
      throw error
    }
    await unlink(temporary)
    return
  }
  try{
    await symlink(target,temporary,"dir")
    if(await readlink(link)!==previous)throw new Error(conflict)
    await rename(temporary,link)
  }finally{await rm(temporary,{force:true})}
}
