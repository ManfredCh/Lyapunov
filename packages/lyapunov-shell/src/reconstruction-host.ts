import {createHash,randomUUID} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {access, mkdir, realpath, stat, writeFile, rm} from 'node:fs/promises'
import {join, dirname, resolve} from 'node:path'
import type {Context} from '@deepseek-ai/cordis'
import {SessionId} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-jobs'
import {bindSessionId, sessionNamespace} from '../../lyapunov-contracts/src/session-scope.ts'
import {requireWritableScene} from '../../scene-kit/src/plugin.ts'
import {inspectSplatFile} from '../../scene-kit/src/splat-formats.ts'
import type {SceneOperations} from '../../scene-kit/src/operations.ts'
import {sfmInstall, sfmSolve, sfmStatus} from '../../lyapunov-product-bundle/src/sfm-provider.ts'
import {brushInstall, brushStatus, brushTrain,validateGaussianPly} from '../../lyapunov-product-bundle/src/brush-provider.ts'
import {ReconstructionUpload} from './reconstruction-upload.ts'
import type {ReconstructionState,ReconstructionOptions} from './reconstruction-panel.tsx'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap { reconstruction_3dgs: 'reconstruction_3dgs' }
}
type Register=(path:string,methods:readonly ('GET'|'POST')[],fn:(req:Request)=>Promise<Response>)=>void
type View=Omit<ReconstructionState,'files'>&{provider:'brush';runId?:string;asset?:{resourceId:string;version:number;preview?:unknown}}
type Task={dir:string;view:View;upload?:ReconstructionUpload;abort:AbortController;output?:string;sha256?:string;preview?:unknown;job?:Promise<void>;busy?:boolean}
const provider = 'brush' as const
const engine = 'Brush 0.3 · COLMAP 4.2'
const verified = '已校验 Brush 与相机解算环境。'
function checkProvider(value: unknown) {
  if (value !== undefined && value !== provider) throw Error('不支持此重建引擎。')
}
const stateError=(value:unknown)=>String(value instanceof Error?value.message:value).replace(/(?:https?:\/\/|file:\/\/)\S+/g,'[URL]').replace(/(?:\/[^/\s]+){3,}/g,'[本机路径]').slice(0,380)
const active=(view?:View)=>view && ['uploading','running','installing','importing'].includes(view.phase)
const response=(v:unknown)=>Response.json(v,{headers:{'cache-control':'private, no-store'}})

export function validateReconstructionOptions(raw:unknown):ReconstructionOptions{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('重建参数缺失')
  const {maxFrames,maxWidth,fps,steps,mode}=raw as ReconstructionOptions
  if(Object.keys(raw).some(k=>!['maxFrames','maxWidth','fps','steps','mode'].includes(k))||
     !Number.isInteger(maxFrames)||maxFrames<8||maxFrames>4096||!Number.isInteger(maxWidth)||maxWidth<320||maxWidth>2048||
     !Number.isFinite(fps)||fps<.1||fps>10||!Number.isInteger(steps)||steps<100||steps>30000||
     !['sequential','incremental','unordered'].includes(mode))throw Error('照片帧数、分辨率、步数或匹配模式错误。')
  if(mode==='unordered' && maxFrames>300)throw Error('无序照片全匹配仅支持 300 张以内。长序列请按拍摄顺序排列。')
  return {maxFrames,maxWidth,fps,steps,mode}
}

export async function checkReconstructionOutput(path:string,signal:AbortSignal){
  const count=await validateGaussianPly(path,signal)
  const fact=await inspectSplatFile(path,'ply',{signal})
  if(!count||fact.format!=='ply'||!fact.gaussian||fact.vertexCount!==count)throw Error('输出未通过 3DGS PLY 格式核验。')
  return {gaussians:count,bytes:(await stat(path)).size}
}

async function digest(path:string,signal:AbortSignal){
  const hash=createHash('sha256')
  for await (const chunk of createReadStream(path,{signal}))hash.update(chunk)
  return hash.digest('hex')
}

/** 场景库将可视高斯登记为 background。单独入库，待用户选定位置再挂载。 */
export function registerReconstructedSplat(scene:SceneOperations,path:string,runId:string){
  return scene.import({path,name:'3DGS · '+runId.slice(0,8),category:'background',
    physicalize:false,storage:scene.layout.split?'materialized':'cas',folder:'3DGS 重建',tags:['3dgs',provider]})
}

/** 对无 Content-Length 的流式请求也限制内存，避免把整段视频读入内存。 */
async function readBounded(req:Request,limit:number) {
  const length=req.headers.get('content-length')
  if(length!==null&&(!/^\d+$/.test(length)||Number(length)>limit))throw Error('重建请求体过大。')
  const stream=req.body?.getReader()
  if(!stream)throw Error('重建请求体缺失。')
  const parts:Uint8Array[]=[]
  let total=0
  try {
    for(;;){
      const {done,value}=await stream.read()
      if(done)break
      total+=value.byteLength
      if(total>limit){await stream.cancel().catch(()=>{});throw Error('重建请求体过大。')}
      parts.push(value)
    }
    return Buffer.concat(parts,total)
  }finally{stream.releaseLock()}
}

/** 独立媒体目录归本次运行所有；工作台与对话框共用同一会话、Job 和资产导入路径。 */
export function registerReconstruction(ctx:Context,register:Register,config:{
  captureRoot?:string;productRoot:string;sceneFor:(key:string)=>SceneOperations
  downloadRegion?:()=>'zh_CN'|'en_US'
}){
  const tasks=new Map<string,Task>()
  const workspace=config.captureRoot?join(dirname(resolve(config.captureRoot)),'reconstruction'):undefined
  const external=workspace?join(workspace,'modules'):''
  const script=join(config.productRoot,'packages/lyapunov-shell/python/reconstruct_sfm.py')
  let installing:Task|undefined, training:Task|undefined, disposed=false
  const binding=async (req:Request,write:boolean)=>{
    if(!workspace||disposed)throw Error('3DGS 工作区尚未就绪。')
    const query=new URL(req.url).searchParams
    const session=await bindSessionId(ctx,query.get('sessionId'),'3DGS 重建')
    for (const value of query.getAll('provider')) checkProvider(value)
    if(!write)return {session,check:()=>{}}
    const resolved=await ctx.sessionController.resolveAgent(SessionId(session))
    if('error' in resolved)throw resolved.error
    const check=()=>{
      if(disposed)throw Error('工作台已关闭。')
      requireWritableScene(ctx,resolved.agent,'3DGS 重建')
    }
    check()
    return {session,check}
  }
  const probe=async()=>{
    const [sfm,trainer]=await Promise.all([sfmStatus(external),brushStatus(external)])
    const worker=await access(script).then(()=>true,()=>false)
    const installed=sfm.installed&&trainer.installed&&worker
    return {installed,detail:installed?undefined:!worker?'当前安装包缺少重建程序。':[sfm.reason,trainer.reason].filter(Boolean).map(stateError).join(' · ')}
  }
  const current=(key:string,runId:unknown)=>{
    const task=tasks.get(key)
    if(!task||typeof runId!=='string'||task.view.runId!==runId)throw Error('重建任务已切换，请刷新。')
    return task
  }
  const release=async(task:Task)=>{
    if(task.upload)await task.upload.cancel().catch(()=>{})
    task.upload=undefined
  }
  const cancel=async(task:Task)=>{
    if(!active(task.view)||task.view.phase==='importing')return
    task.abort.abort()
    await task.job
    // 若尚未开始调度，任务没有 finally 可以释放安装锁。旧回调会在首次写入前检查 signal。
    if(installing===task)installing=undefined
    if(training===task)training=undefined
    await release(task)
    task.view={provider,engine,installed:task.view.installed,runId:task.view.runId,phase:'cancelled',detail:'任务已取消。'}
  }
  function submit(task:Task,session:string,install:boolean,check:()=>void,options?:ReconstructionOptions){
    const {signal}=task.abort
    const progress=(fraction:number,detail:string)=>{
      if(!signal.aborted && tasks.get(session)===task){
        task.view.progress=Math.max(0,Math.min(1,fraction))
        task.view.detail=stateError(detail)
      }
    }
    const part=(from:number,to:number)=>({signal,progress:(f:number,msg:string)=>progress(from+(to-from)*f,msg)})
    if(install)installing=task
    else training=task
    task.view.phase=install?'installing':'running'
    try{
      // 一次安装使用同一个下载区域，调整偏好只影响后续任务。
      const region=install ? (config.downloadRegion?.() ?? 'en_US') : undefined
      const jobId=ctx.jobs.start({
        owner:SessionId(session),kind:'reconstruction_3dgs',
        label:(install?'安装 · ':'重建 · ')+engine,outputLimitBytes:8192,
        run:()=>{
          const produce=async()=>{
            signal.throwIfAborted()
            check()
            if(install){
              await mkdir(external,{recursive:true,mode:0o700})
              if(await realpath(external)!==external)throw Error('重建模块根目录不能是符号链接。')
              await sfmInstall(external,part(0,.4),region)
              check();signal.throwIfAborted()
              await brushInstall(external,part(.4,.96),region)
              const note=await probe()
              if(!note.installed)throw Error(note.detail??'重建模块复核失败。')
              task.view.installed=true
              task.view.phase='idle'
              progress(1,verified)
            }else{
              if(!options||!task.upload)throw Error('重建输入尚未就绪。')
              await task.upload.finish()
              check();signal.throwIfAborted()
              const data=join(task.dir,'sparse-data')
              const started=performance.now()
              const camera=await sfmSolve(external,script,task.upload.directory,data,options,part(.02,.52))
              check();signal.throwIfAborted()
              const solved=performance.now(),output=join(task.dir,'trained')
              const limits={steps:options.steps,maxWidth:options.maxWidth,maxGaussians:Math.min(1000000,Math.max(60000,options.steps*40))}
              const ply=await brushTrain(external,data,output,limits,part(.52,.99))
              const trained=performance.now()
              const proof=await checkReconstructionOutput(ply,signal)
              task.sha256=await digest(ply,signal)
              task.preview=camera.preview
              check();signal.throwIfAborted()
              const result={cameraSeconds:(solved-started)/1000,trainingSeconds:(trained-solved)/1000,cameras:camera.registeredImages,frames:camera.frames,points:camera.points3D,solver:camera.solver,...proof}
              await writeFile(join(task.dir,'result.json'),JSON.stringify({engine,provider,revision:'v0.3.0',options,...result,sha256:task.sha256,preview:task.preview,scale:'arbitrary'},null,2),{flag:'wx',mode:0o600})
              signal.throwIfAborted()
              task.output=ply;task.view.result=result;task.view.phase='done'
              progress(1,(camera.solver==='glomap'?'GLOMAP':'增量解算')+' · 注册 '+camera.registeredImages+'/'+camera.frames+' 个视角。可导入素材库，尺度未标定。')
            }
          }
          task.job=produce().catch(error=>{
            task.view.phase=signal.aborted?'cancelled':'failed'
            task.view.detail=undefined
            if(!signal.aborted)task.view.error=stateError(error)
            task.view.progress=undefined
          }).finally(async()=>{
            await release(task)
            // 相机中间文件与原视频仅服务本次执行，用户保留的是已核验的 PLY 与运行事实。
            if(!install)await rm(join(task.dir,'sparse-data'),{force:true,recursive:true}).catch(()=>{})
            if(installing===task)installing=undefined
            if(training===task)training=undefined
          })
          return {
            cancel:()=>task.abort.abort(),
            done:task.job.then(()=>{
              const status=signal.aborted?'killed' as const:task.view.phase==='failed'?'failed' as const:'completed' as const
              if(signal.aborted)task.view.phase='cancelled'
              const result=JSON.stringify(task.view)
              return {status,result}
            }),
          }
        },
      })
      // 页面已接管结果。保持有效等待，避免 DSH 把完成通知作为新会话请求。
      void ctx.jobs.wait(jobId,24*60*60*1000,SessionId(session)).catch(()=>{})
    }catch(e){
      if(installing===task)installing=undefined
      if(training===task)training=undefined
      task.view.phase='failed';task.view.error=stateError(e);void release(task)
      throw e
    }
  }
  register('reconstruction-chunk',['POST'],async req=>{
    const {session,check}=await binding(req,true)
    const q=new URL(req.url).searchParams,task=current(session,q.get('runId'))
    if(task.view.phase!=='uploading'||!task.upload||task.busy)throw Error('该任务不再接收文件。')
    const index=q.get('index'),offset=q.get('offset')
    if(!index||!offset||!/^\d+$/.test(index)||!/^\d+$/.test(offset))throw Error('上传偏移无效。')
    const data=await readBounded(req,4*1024**2)
    check();task.abort.signal.throwIfAborted()
    const next=await task.upload.append(Number(index),Number(offset),data)
    return response({offset:next})
  })
  register('reconstruction',['GET','POST'],async req=>{
    if(req.method==='GET'){
      const {session}=await binding(req,false)
      const existing=tasks.get(session)
      if(existing){
        if(!active(existing.view)&&!existing.view.installed&&!installing){
          const status=await probe()
          if(status.installed&&tasks.get(session)===existing&&!active(existing.view)){
            existing.view.installed=true
            existing.view.detail=verified
          }
        }
        return response(existing.view)
      }
      const state=await probe()
      const pending=tasks.get(session)
      return pending ? response(pending.view) : response({provider,engine,phase:'idle',...state})
    }
    const body=JSON.parse((await readBounded(req,3*1024**2)).toString('utf8')) as {action?:string;runId?:string;options?:unknown;files?:unknown;provider?:unknown}
    if(!body||typeof body!=='object'||Array.isArray(body))throw Error('重建参数格式错误。')
    const {session,check}=await binding(req,body.action!=='cancel')
    checkProvider(body.provider)
    if(body.provider!==undefined&&body.action!=='install'&&body.action!=='upload')throw Error('任务已绑定重建引擎，不允许切换。')
    if(body.action==='cancel'){
      const task=current(session,body.runId)
      await cancel(task)
      return response(task.view)
    }
    if(body.action==='install'||body.action==='upload'){
      if(active(tasks.get(session)?.view)||tasks.get(session)?.busy)throw Error('当前会话已有重建任务。')
      if(installing)throw Error('重建工具正在安装，完成后请刷新。')
      const install=body.action==='install'
      const runId=randomUUID(), dir=join(sessionNamespace(workspace!,session),runId)
      const task:Task={dir,abort:new AbortController(),view:{provider,engine,installed:!install,phase:install?'installing':'uploading',runId}}
      tasks.set(session,task)
      if(install){submit(task,session,true,check);return response(task.view)}
      try{
        const status=await probe()
        if(!status.installed){task.view.installed=false;throw Error(status.detail||'请先安装重建工具。')}
        check();task.abort.signal.throwIfAborted()
        await mkdir(dirname(dir),{recursive:true,mode:0o700})
        task.upload=await ReconstructionUpload.create(dir,body.files)
        if(task.abort.signal.aborted){await release(task);throw Error('已取消上传。')}
        return response(task.view)
      }catch(e){task.view.phase=task.abort.signal.aborted?'cancelled':'failed';task.view.error=stateError(e);return response(task.view)}
    }
    const task=current(session,body.runId)
    if(body.action==='start'){
      if(task.view.phase!=='uploading'||!task.upload||task.busy)throw Error('请先完成上传。')
      if(training)throw Error('已有重建任务在使用此工作台的计算资源。')
      const options=validateReconstructionOptions(body.options)
      submit(task,session,false,check,options)
      return response(task.view)
    }
    if(body.action==='import'){
      if(task.view.phase==='imported')return response(task.view)
      if(!task.output||!task.view.result||task.view.phase!=='done'||task.busy)throw Error('当前任务没有可导入的重建结果。')
      task.busy=true
      try{
        const record=await checkReconstructionOutput(task.output,task.abort.signal)
        if(record.bytes!==task.view.result.bytes || record.gaussians!==task.view.result.gaussians ||
          !task.sha256||task.sha256!==await digest(task.output,task.abort.signal))throw Error('重建产物已改变。')
        check()
        const result=await registerReconstructedSplat(config.sceneFor(session),task.output,task.view.runId!)
        task.view.asset={resourceId:result.resource.ref.resourceId,version:result.resource.ref.version,preview:task.preview}
        task.view.phase='imported'
        return response(task.view)
      }finally{task.busy=false}
    }
    throw Error('未知重建操作。')
  })
  ctx.effect(()=>async()=>{
    disposed=true
    await Promise.all([...tasks.values()].map(cancel))
    tasks.clear()
  })
}
