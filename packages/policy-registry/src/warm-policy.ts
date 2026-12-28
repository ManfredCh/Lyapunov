import type { BoundSource } from '../../sim-contract/src/control-sources.ts'

import { lstat, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'

type Checks = Array<Record<string,unknown>>

/** 只属于当前常驻进程。每次仍读取清单、适配器、实体模型和世界状态。
 * 普通文件的内容散列仅在完整路径、原件身份及纳秒级变更时间全部未变时复用。
 * 链接或无法可靠取得身份时始终走原先的逐字节校验。
 */
export class WarmFileChecks {
  private last?:{stamp:string;checks:Checks}

  private async snapshot(manifest:string,paths:string[]){
    if(!paths.length||paths.length>256)return
    try{
      const rows=await Promise.all(paths.map(async path=>{
        const [file,actual]=await Promise.all([lstat(path,{bigint:true}),realpath(path)])
        if(!file.isFile()||!file.ino||!file.ctimeNs||actual!==resolve(path))return
        return [path,file.dev,file.ino,file.size,file.ctimeNs,file.mtimeNs].map(String)
      }))
      if(rows.every(Boolean))return JSON.stringify([manifest,rows])
    }catch{ /* 缺失文件由原校验器说明。 */ }
  }

  async verify(manifest:string,paths:string[],read:()=>Promise<Checks>){
    const before=await this.snapshot(manifest,paths)
    const cached=before&&this.last?.stamp===before?this.last:undefined
    const checks=cached?cached.checks.map(row=>({...row})):await read()
    if(!before){this.last=undefined;return checks}
    if(await this.snapshot(manifest,paths)!==before){
      this.last=undefined
      throw Error('POLICY_FILES_CHANGED_DURING_VERIFY')
    }
    if(!cached&&checks.length&&checks.every(row=>row.valid===true))
      this.last={stamp:before,checks:checks.map(row=>({...row}))}
    return checks
  }
}

type Worker = { readonly files?:WarmFileChecks; close(): Promise<void>; exited: Promise<void> }
type Slot<T> = {
  binding:string
  python:string
  weights:string
  process:T
  state:'preparing'|'idle'|'leased'
  uses:number
  detach:()=>void
}

function binding(source:BoundSource) {
  const t=source.target,i=source.identity
  return JSON.stringify([t.sceneId,t.worldId,t.expectedGeneration,t.expectedRevision,t.entityId,
    source.kind,i.provider,i.modelId,i.revision])
}

/**
 * 每个宿主有界，单会话至多一份。只保留预先验证过的 G1 CPU 解释器，不缓存用户动作或观测。
 * 同一时刻只允许一个使用者。成功或已确认停止后方可重新租用，期间可被卸载或随会话释放。
 * 默认不按时间销毁。显式传入正数可限制空闲时长，计时不会中断执行。
 */
export class WarmPolicies<T extends Worker> {
  private slots=new Map<string,Slot<T>>()
  private closing=new Set<Promise<void>>()
  private disposed=false
  constructor(private ttl=0,private capacity=4){}

  private drop(owner:string,slot:Slot<T>){
    if(this.slots.get(owner)!==slot)return
    this.slots.delete(owner)
    slot.detach()
    const close=slot.process.close()
    this.closing.add(close)
    void close.finally(()=>this.closing.delete(close)).catch(()=>{})
  }

  private idle(owner:string,slot:Slot<T>){
    slot.detach()
    slot.state='idle'
    if(this.ttl>0){
      const timer=setTimeout(()=>this.drop(owner,slot),this.ttl)
      timer.unref()
      slot.detach=()=>clearTimeout(timer)
    }else slot.detach=()=>{}
    // 回收优先淘汰最久未使用的空闲进程。
    this.slots.delete(owner)
    this.slots.set(owner,slot)
  }

  files(owner:string,source:BoundSource){
    const slot=this.slots.get(owner)
    if(slot?.state==='idle'&&slot.binding===binding(source))return slot.process.files
  }

  release(owner:string,source?:BoundSource){
    const slot=this.slots.get(owner)
    if(slot&&(!source||slot.binding===binding(source)))this.drop(owner,slot)
  }

  /** 前置检查失败只清理空闲缓存，不能误杀另一条已取得控制权的任务。 */
  invalidateIdle(owner:string){
    const slot=this.slots.get(owner)
    if(slot?.state==='idle')this.drop(owner,slot)
  }

  private match(owner:string,source:BoundSource,python:string,weights:string){
    if(this.disposed)throw Error('POLICY_PLUGIN_DISPOSED')
    const slot=this.slots.get(owner)
    if(!slot)return
    if(slot.state!=='idle')throw Error('POLICY_WORKER_BUSY')
    if(slot.binding!==binding(source)||slot.python!==python||slot.weights!==weights){
      this.drop(owner,slot)
      return
    }
    return slot
  }

  ready(owner:string,source:BoundSource,python:string,weights:string){
    return !!this.match(owner,source,python,weights)
  }

  async prepare(owner:string,source:BoundSource,python:string,weights:string,signal:AbortSignal,
    create:()=>T,load:(process:T)=>Promise<void>){
    signal.throwIfAborted()
    if(this.ready(owner,source,python,weights))return
    if(this.slots.size>=this.capacity){
      const victim=[...this.slots].find(([,s])=>s.state==='idle')
      if(!victim)throw Error('POLICY_WORKER_CAPACITY')
      this.drop(...victim)
    }
    const process=create()
    const expire=()=>this.drop(owner,slot)
    const slot:Slot<T>={binding:binding(source),python,weights,process,state:'preparing',uses:0,
      detach:()=>signal.removeEventListener('abort',expire)}
    this.slots.set(owner,slot)
    signal.addEventListener('abort',expire,{once:true})
    void process.exited.then(expire,expire)
    try{
      await load(process)
      signal.throwIfAborted()
      if(this.slots.get(owner)!==slot)throw Error('POLICY_WARM_REPLACED')
      this.idle(owner,slot)
    }catch(error){
      expire()
      signal.throwIfAborted()
      throw error
    }
  }

  acquire(owner:string,source:BoundSource,python:string,weights:string){
    const slot=this.match(owner,source,python,weights)
    if(!slot)return
    slot.detach()
    slot.state='leased'
    const useCount=++slot.uses
    const current=()=>this.slots.get(owner)===slot&&slot.state==='leased'&&slot.uses===useCount
    return {
      process:slot.process, useCount,
      check:()=>{if(!current())throw Error('POLICY_WORKER_RETIRED')},
      finish:(healthy:boolean)=>{
        if(!current())return
        if(healthy)this.idle(owner,slot)
        else this.drop(owner,slot)
      },
    }
  }

  /** 兼容需要完全接管进程的旧调用。常驻执行只使用 acquire。 */
  take(owner:string,source:BoundSource,python:string,weights:string){
    if(this.disposed)return
    const slot=this.match(owner,source,python,weights)
    if(!slot)return
    slot.detach()
    this.slots.delete(owner)
    return slot.process
  }

  async dispose(){
    this.disposed=true
    for(const [owner,slot] of this.slots)this.drop(owner,slot)
    await Promise.all([...this.closing])
  }
}
