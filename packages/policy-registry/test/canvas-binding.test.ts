import {afterEach,expect,mock,spyOn,test} from 'bun:test'
import {mkdtemp,rm,writeFile,rename,symlink,mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import * as defaults from '../src/default-robot-policies.ts'
import * as matching from '../src/match.ts'
import * as execution from '../src/execution.ts'
import * as adapter from '../src/adapter.ts'
import {apply} from '../src/plugin.ts'
import type {PolicyControl,BoundSource} from '../../sim-contract/src/control-sources.ts'
import {policyDirectory,hashFile} from '../src/source.ts'
import {WarmPolicies,WarmFileChecks} from '../src/warm-policy.ts'

afterEach(()=>mock.restore())
const target={sceneId:'s',entityId:'g1',worldId:'w',expectedGeneration:1,expectedRevision:3}
const agent={session:{header:{id:'canvas-test'}}}
const sequence={segments:[{seconds:1,vx:0.2,vy:0,yaw:0}]}

function fakeWorker(){
 let finish!:()=>void
 const exited=new Promise<void>(resolve=>{finish=resolve})
 return {exited,close:mock(async()=>finish())}
}
const warmSource:BoundSource={kind:'policy',target,identity:{provider:'github',modelId:'fixture/g1',revision:'head'}}
test('预热进程按会话和绑定单次移交，不共用之前的进程',async()=>{
 const pool=new WarmPolicies<ReturnType<typeof fakeWorker>>()
 const cpu=fakeWorker()
 await pool.prepare('one',warmSource,'py','weights',new AbortController().signal,()=>cpu,async()=>{})
 expect(pool.take('two',warmSource,'py','weights')).toBeUndefined()
 expect(pool.take('one',warmSource,'py','weights')).toBe(cpu)
 expect(pool.take('one',warmSource,'py','weights')).toBeUndefined()
 await pool.dispose()
 expect(cpu.close).not.toHaveBeenCalled()
 await cpu.close()
})
test('切换实体、代次、场景、权重、身份或解释器均回收旧预热',async()=>{
 const pool=new WarmPolicies<ReturnType<typeof fakeWorker>>()
 for(const [source,py,weights] of [
  [{...warmSource,target:{...target,entityId:'other'}},'py','a'],
  [{...warmSource,target:{...target,expectedGeneration:2}},'py','a'],
  [{...warmSource,target:{...target,expectedRevision:4}},'py','a'],
  [{...warmSource,identity:{...warmSource.identity,revision:'new'}},'py','a'],
  [warmSource,'py2','a'],[warmSource,'py','b']
 ] as const){
  const cpu=fakeWorker()
  await pool.prepare('one',warmSource,'py','a',new AbortController().signal,()=>cpu,async()=>{})
  expect(pool.take('one',source,py,weights)).toBeUndefined()
  expect(cpu.close).toHaveBeenCalledTimes(1)
 }
 await pool.dispose()
})
test('预热期间卸载、失效、取消、失败及插件释放都关闭未移交的进程',async()=>{
 const pool=new WarmPolicies<ReturnType<typeof fakeWorker>>(100)
 for(const mode of ['abort','release','failed','expired','dispose']){
  const cpu=fakeWorker(),stop=new AbortController()
  const start=pool.prepare('one',warmSource,'py','a',stop.signal,()=>cpu,async()=>{
   if(mode==='abort')stop.abort(Error('cancelled'))
   if(mode==='failed')throw Error('failed')
  })
  if(mode==='abort'||mode==='failed')await expect(start).rejects.toThrow()
  else await start
  if(mode==='release')pool.release('one',warmSource)
  if(mode==='expired')await new Promise(resolve=>setTimeout(resolve,150))
  if(mode==='dispose')await pool.dispose()
  expect(cpu.close).toHaveBeenCalledTimes(1)
  expect(pool.take('one',warmSource,'py','a')).toBeUndefined()
 }
})
function host(root:string,scene={},sim={}){
 const services=new Map<string,any>(),tools=new Map<string,any>()
 services.set('scene',{forSession:()=>scene})
 services.set('sim',{forSession:()=>sim})
 const ctx={get:(name:string)=>services.get(name),reflect:{provide:(name:string,value:unknown)=>services.set(name,value)},
  tools:{register:(tool:any)=>tools.set(tool.name,tool)},commands:{register:()=>{}},jobs:{start:()=>{throw Error('unexpected job')}},effect:()=>()=>{}}
 apply(ctx as any,{guest:true,dataDirectory:root})
 const call=(name:string,input:unknown)=>tools.get(name).execute({input},{agent,signal:new AbortController().signal})
 return {services,call,control:services.get('policyControl') as PolicyControl}
}
async function g1(call:ReturnType<typeof host>['call']):Promise<BoundSource>{
 const list=await call('policy_download_sources',{})
 return {target,kind:'policy',identity:list.models.find((m:any)=>m.adapterId==='unitree-g1-12dof-v1').identity}
}
async function isolated(run:(root:string)=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'canvas-binding-'))
 try{await run(root)}finally{await rm(root,{recursive:true,force:true})}
}
test('Guest 复用随包供给准备，缓存隔离，工具不能写入内部执行参数',()=>isolated(async root=>{
 const prepare=spyOn(defaults,'prepareDefaultRobotPolicies').mockResolvedValue([])
 const {call,services}=host(root)
 await services.get('policyDefaults').prepare()
 await services.get('policyDefaults').prepare()
 expect(prepare).toHaveBeenCalledTimes(1)
 expect(prepare.mock.calls[0]![1]).toBe(root)
 expect((await services.get('policyModels').list()).code).toBe('GUEST_PRODUCT_SERVICE_FORBIDDEN')
 for(const input of [{sequence},{assertWritable:true},{onProgress:true}])
  await expect(call('policy_execute',input)).rejects.toThrow('POLICY_INTERNAL_CONTROL_ONLY')
}))
test('策略段传真实回执，重验宿主及会话权限；VLA 不接收组合参数',()=>isolated(async root=>{
 const {call,control,services}=host(root),source=await g1(call)
 spyOn(matching,'matchPolicy').mockResolvedValue({status:'MATCHED',sceneRevision:3,adapter:{},vlaAdapter:{}} as any)
 const receipt={controls:10,runId:'real',segments:1,predictions:0,minHeightM:0.7,maxTiltRad:0}
 const execute=spyOn(execution,'executePolicy').mockResolvedValue({status:'COMPLETED',...receipt} as any)
 const signal=new AbortController().signal
 let writable=true
 const guard=()=>{if(!writable)throw Error('HOST_NOT_WRITABLE')}
 const progress=mock(()=>{})
 expect(await control.execute(agent,source,1,undefined,signal,sequence,guard,progress)).toEqual(receipt)
 expect(execute.mock.calls[0]![1].onProgress).toBe(progress)
 const request=execute.mock.calls[0]![1]
 expect(request.sequence).toEqual(sequence)
 writable=false
 expect(()=>request.assertWritable!()).toThrow('HOST_NOT_WRITABLE')
 services.set('sandboxPolicy',{resolve:()=>({mode:'read-only'})})
 expect(()=>request.assertWritable!()).toThrow('SCENE_POLICY_READ_ONLY')
 services.delete('sandboxPolicy')
 await control.execute(agent,{...source,kind:'vla'},1,undefined,signal,sequence,guard,progress)
 expect(execute.mock.calls[1]![1].onProgress).toBe(progress)
 expect(execute.mock.calls[1]![1]).not.toHaveProperty('sequence')
 expect(execute.mock.calls[1]![1]).not.toHaveProperty('assertWritable')
}))
test('取消与停止失败同时发生时报告未确认停止',()=>isolated(async root=>{
 const {call,control}=host(root),source=await g1(call),controller=new AbortController()
 spyOn(matching,'matchPolicy').mockResolvedValue({status:'MATCHED',sceneRevision:3,adapter:{}} as any)
 spyOn(execution,'executePolicy').mockImplementation(async()=>{
  controller.abort()
  return {status:'CANCELLED',stop:{status:'FAILED',reason:'lost'}} as any
 })
 await expect(control.execute(agent,source,1,undefined,controller.signal,sequence)).rejects.toThrow('CONTROL_STOP_UNCONFIRMED')
}))
test('固定模型策略在停止前拒绝不同本体，复制到新路径的同一原件可重建 manual 世界',()=>isolated(async root=>{
 const path=join(root,'actual.xml'),other=join(root,'other.xml')
 await writeFile(path,'<mujoco model="actual"/>')
 await writeFile(other,'<mujoco model="other"/>')
 const snapshot={sceneId:'s',revision:3,entities:[{entityId:'g1',resources:[{}],components:{mujoco:{sourcePath:path}}}]}
 const scene={scene:{snapshot:async()=>snapshot,commit:async()=>({...snapshot,revision:4})},inspect:async()=>snapshot,resources:{
  recordFor:async()=>({ref:{original:{mimeType:'application/x-mjcf+xml',uri:path},representations:[]}}),
  verifyReference:async()=>({valid:true})}}
 const open=mock(async()=>({worldId:'new',worldGeneration:2}))
 const stop=mock(async()=>{}),sim={open,close:async()=>{},listWorlds:async()=>[{worldId:'w',sceneId:'s',engineId:'mujoco',worldGeneration:1,appliedSceneRevision:3}],describe:async()=>({}),stop}
 const {call}=host(root,scene,sim),{identity}=await g1(call)
 const worldOptions={clock:'manual',timestepS:0.005,ground:true}
 spyOn(adapter,'preparePolicy').mockResolvedValue({status:'PREPARED',components:{},worldOptions,adapter:{engine:'mujoco',modelSourcePath:other,modelSha256:'other'}} as any)
 await expect(call('policy_activate',{...target,identity})).rejects.toThrow('ROBOT_PHYSICS_MODEL_MISMATCH')
 expect(stop).not.toHaveBeenCalled()
 await writeFile(other,'<mujoco model="actual"/>')
 spyOn(matching,'matchPolicy').mockResolvedValue({status:'MATCHED',sceneRevision:4} as any)
 const applied=await call('policy_activate',{...target,identity})
 expect(applied).toMatchObject({status:'ACTIVE_MATCHED',snapshot:{revision:4},world:{worldId:'new',worldGeneration:2},executionStarted:false})
 expect(stop).toHaveBeenCalledTimes(1)
 expect(open).toHaveBeenCalledWith(applied.snapshot,worldOptions,expect.any(AbortSignal))
}))

test('常驻 G1 连续租用时互斥、旧回执不能归还新任务、卸载后释放',async()=>{
 const pool=new WarmPolicies<ReturnType<typeof fakeWorker>>()
 const cpu=fakeWorker(),create=mock(()=>cpu),load=mock(async()=>{})
 const prepare=()=>pool.prepare('one',warmSource,'runtime','file',new AbortController().signal,create,load)
 const acquire=()=>pool.acquire('one',warmSource,'runtime','file')
 await prepare()
 await prepare()
 expect(create).toHaveBeenCalledTimes(1)
 expect(load).toHaveBeenCalledTimes(1)
 const first=acquire()!
 expect(first.useCount).toBe(1)
 expect(first.process).toBe(cpu)
 expect(acquire).toThrow('POLICY_WORKER_BUSY')
 await expect(prepare()).rejects.toThrow('POLICY_WORKER_BUSY')
 first.finish(true)
 const second=acquire()!
 expect(second.useCount).toBe(2)
 expect(second.process).toBe(cpu)
 expect(first.check).toThrow('POLICY_WORKER_RETIRED')
 pool.invalidateIdle('one')
 second.check()
 first.finish(false)
 expect(acquire).toThrow('POLICY_WORKER_BUSY')
 expect(cpu.close).not.toHaveBeenCalled()
 pool.release('one',{...warmSource,target:{...target,expectedGeneration:3}})
 second.check()
 pool.release('one',warmSource)
 expect(second.check).toThrow('POLICY_WORKER_RETIRED')
 second.finish(true)
 expect(acquire()).toBeUndefined()
 expect(cpu.close).toHaveBeenCalledTimes(1)
 await pool.dispose()
})
test('前置核验失败只回收本会话空闲进程',async()=>{
 const pool=new WarmPolicies<ReturnType<typeof fakeWorker>>(),cpu=fakeWorker()
 await pool.prepare('one',warmSource,'py','a',new AbortController().signal,()=>cpu,async()=>{})
 pool.invalidateIdle('two')
 expect(cpu.close).not.toHaveBeenCalled()
 pool.invalidateIdle('one')
 expect(cpu.close).toHaveBeenCalledTimes(1)
 expect(pool.acquire('one',warmSource,'py','a')).toBeUndefined()
 await pool.dispose()
})
test('宿主容量边界不淘汰使用中的进程；执行失败、子进程退出和销毁均回收',async()=>{
 const pool=new WarmPolicies<ReturnType<typeof fakeWorker>>(0,2)
 const workers=[fakeWorker(),fakeWorker(),fakeWorker(),fakeWorker()]
 const prepare=(i:number)=>pool.prepare(String(i),warmSource,'rt','a',new AbortController().signal,()=>workers[i]!,async()=>{})
 const use=(i:number)=>pool.acquire(String(i),warmSource,'rt','a')
 await prepare(0)
 await prepare(1)
 const a=use(0)!,b=use(1)!
 await expect(prepare(2)).rejects.toThrow('POLICY_WORKER_CAPACITY')
 b.finish(true)
 await prepare(2)
 expect(workers[1]!.close).toHaveBeenCalledTimes(1)
 a.check()
 a.finish(false)
 expect(use(0)).toBeUndefined()
 expect(workers[0]!.close).toHaveBeenCalledTimes(1)
 await workers[2]!.close()
 expect(use(2)).toBeUndefined()
 await prepare(3)
 const active=use(3)!
 await pool.dispose()
 expect(active.check).toThrow('POLICY_WORKER_RETIRED')
 expect(workers[3]!.close).toHaveBeenCalledTimes(1)
 await expect(prepare(3)).rejects.toThrow('POLICY_PLUGIN_DISPOSED')
})
test('准备尚未完成时不能使用，显式 TTL 只会淘汰空闲策略；替换同路径文件可检出',async()=>isolated(async root=>{
 const pool=new WarmPolicies<ReturnType<typeof fakeWorker>>(60),cpu=fakeWorker()
 let resume!:()=>void
 const loaded=pool.prepare('one',warmSource,'py','a',new AbortController().signal,()=>cpu,()=>new Promise<void>(resolve=>{resume=resolve}))
 expect(()=>pool.acquire('one',warmSource,'py','a')).toThrow('POLICY_WORKER_BUSY')
 resume();await loaded
 const lease=pool.acquire('one',warmSource,'py','a')!
 await new Promise(resolve=>setTimeout(resolve,90))
 lease.check()
 expect(cpu.close).not.toHaveBeenCalled()
 lease.finish(true)
 await new Promise(resolve=>setTimeout(resolve,100))
 expect(cpu.close).toHaveBeenCalledTimes(1)
 await pool.dispose()
 const file=join(root,'weights.pt')
 const a={weightsPath:file,sourceRevision:'v1',modelSha256:'initial'} as adapter.PreparedAdapter
 await writeFile(file,'first')
 const original=await execution.weightBinding(a)
 expect(await execution.weightBinding({...a,sourceRevision:'v2'})).not.toEqual(original)
 await writeFile(file,'new data')
 expect(await execution.weightBinding(a)).not.toEqual(original)
}))

test('常驻核验仅复用本会话同一组原件，替换、原地编辑和符号链接必须重新读取',()=>isolated(async root=>{
 const file=join(root,'weights'),next=join(root,'incoming'),cache=new WarmFileChecks()
 await writeFile(file,'abc')
 const read=mock(async()=>[{valid:true,path:'weights'}])
 const verify=(manifest='1')=>cache.verify(manifest,[file],read)
 const output=await verify()
 output[0]!.valid=false
 expect((await verify())[0]!.valid).toBe(true)
 expect(read).toHaveBeenCalledTimes(1)
 await writeFile(file,'edf')
 await verify()
 expect(read).toHaveBeenCalledTimes(2)
 await writeFile(next,'edf')
 await rename(next,file)
 await verify()
 expect(read).toHaveBeenCalledTimes(3)
 await verify('2')
 expect(read).toHaveBeenCalledTimes(4)
 await rename(file,next)
 await symlink(next,file)
 await verify('2')
 await verify('2')
 expect(read).toHaveBeenCalledTimes(6)
 await rm(file)
 const bad=mock(async()=>[{valid:false}])
 expect((await cache.verify('2',[file],bad))[0]!.valid).toBe(false)
 expect(bad).toHaveBeenCalledTimes(1)
}))
test('原件在散列期间变化时不得记入常驻验证记录',()=>isolated(async root=>{
 const file=join(root,'weights'),cache=new WarmFileChecks()
 await writeFile(file,'alpha')
 await expect(cache.verify('1',[file],async()=>{
  await writeFile(file,'beta')
  return [{valid:true}]
 })).rejects.toThrow('POLICY_FILES_CHANGED_DURING_VERIFY')
 const read=mock(async()=>[{valid:false}])
 for(let i=0;i<2;i++)await cache.verify('1',[file],read)
 expect(read).toHaveBeenCalledTimes(2)
}))
test('常驻散列记录只可用于已就绪的同会话同世界，复位失败后终止复用',async()=>{
 const pool=new WarmPolicies<ReturnType<typeof fakeWorker>&{files:WarmFileChecks}>()
 const worker={...fakeWorker(),files:new WarmFileChecks()}
 const start=()=>pool.acquire('one',warmSource,'py','a')
 await pool.prepare('one',warmSource,'py','a',new AbortController().signal,()=>worker,async()=>{})
 expect(pool.files('one',warmSource)).toBe(worker.files)
 expect(pool.files('two',warmSource)).toBeUndefined()
 expect(pool.files('one',{...warmSource,target:{...target,expectedGeneration:2}})).toBeUndefined()
 const job=start()!
 expect(pool.files('one',warmSource)).toBeUndefined()
 job.finish(false)
 expect(worker.close).toHaveBeenCalledTimes(1)
 expect(pool.files('one',warmSource)).toBeUndefined()
 expect(start()).toBeUndefined()
 await pool.dispose()
})

test('策略缓存不能掩盖清单变化、同长度文件篡改或删除',()=>isolated(async root=>{
 const cache=new WarmFileChecks(),identity={provider:'github' as const,modelId:'fixture/g1',revision:'head'}
 const directory=policyDirectory(root,identity.provider,identity.modelId,identity.revision)
 await mkdir(directory,{recursive:true})
 const path='weights.pt',file=join(directory,path),manifest=join(directory,'manifest.json')
 await writeFile(file,'valid')
 const content={...identity,status:'DOWNLOADED',files:[{path,...await hashFile(file,5)}]}
 await writeFile(manifest,JSON.stringify(content))
 const verify=async()=> (await adapter.verifyPolicy(root,identity,cache)).valid
 expect(await verify()).toBe(true)
 expect(await verify()).toBe(true)
 await writeFile(file,'other')
 expect(await verify()).toBe(false)
 await writeFile(file,'valid')
 expect(await verify()).toBe(true)
 await writeFile(manifest,JSON.stringify({...content,modelId:'other/model'}))
 expect(await verify()).toBe(false)
 await writeFile(manifest,JSON.stringify(content))
 expect(await verify()).toBe(true)
 await rm(file)
 expect(await verify()).toBe(false)
}))

test('回执进度仅广播首拍、每 25 拍和换段，VLA 不含额外信息，UI 失败不影响控制',()=>{
 const events:unknown[]=[]
 const input={onProgress:(p:unknown)=>{events.push(p);throw Error('UI_GONE')}}
 for(let i=1;i<=52;i++)execution.reportControlProgress(input,i,i*10,i<7?0:1,i===7,
   ()=>({visualSamples:i,visualHolds:1,predictions:i,privateData:'omitted'}))
 expect(events).toEqual([1,7,25,50].map(i=>({controls:i,stepIndex:i*10,segment:i<7?0:1,visualSamples:i,visualHolds:1,predictions:i})))
 execution.reportControlProgress(input,1,889)
 expect(events.at(-1)).toEqual({controls:1,stepIndex:889})
})

test('持续转向仅延续同一任务、模型和相邻物理步，任一属性变化均清零且不可重复领取',()=>{
 const frame={worldId:'w',generation:1,sceneRevision:7,executionMode:'physical-contact',
   frameId:'f25',stepIndex:25,simTime:0.5,entities:[{entityId:'g1',sensors:{v:1},joints:{},transform:{}}]} as any
 const cmd={seconds:0.5,vx:0,vy:0,yaw:0.25},seq={segments:[cmd],continuation:'mission.1'}
 const key=execution.turnBinding(seq,'g1',frame)!
 expect(key).toBeTruthy()
 const entry={key,use:1,action:[2],start:0,info:{}}
 const memory=new execution.TurnMemory()
 memory.save(entry)
 expect(memory.take(key,2)).toEqual(entry)
 expect(memory.take(key,2)).toBeUndefined()
 for(const patch of [{worldId:'next'},{generation:2},{sceneRevision:8},{executionMode:'replay'},
   {stepIndex:26},{simTime:0.6},{frameId:'f26'},{entities:[{entityId:'g1',sensors:{v:2}}]}]){
  memory.save(entry)
  expect(memory.take(execution.turnBinding(seq,'g1',{...frame,...patch}),2)).toBeUndefined()
  expect(memory.take(key,2)).toBeUndefined()
 }
 for(const patch of [{continuation:'mission.2'},{continuation:undefined},{segments:[cmd,cmd]},
   {segments:[{...cmd,yaw:-0.25}]},{segments:[{...cmd,yaw:0}]},{segments:[{...cmd,yaw:0.1}]},
   {segments:[{...cmd,vx:0.2}]},{segments:[{...cmd,vy:0.2}]},{wam:{}},{live:{}},
   {supervisor:{source:'custom',focus:'turn'}}]){
  memory.save(entry)
  expect(memory.take(execution.turnBinding({...seq,...patch} as any,'g1',frame),2)).toBeUndefined()
 }
 memory.save(entry)
 expect(memory.take(key,3)).toBeUndefined()
 expect(memory.take(key,2)).toBeUndefined()
})
