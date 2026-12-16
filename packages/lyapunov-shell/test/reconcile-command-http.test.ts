import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native"
import { mountTestSessions, createTestSession } from "../../lyapunov-contracts/src/test-session.ts"
/** 真Scene/Resource、原生Session/Scope/CommandRegistry和产品registered HTTP路由；辅助无关服务最薄装配，无Host/GPU。 */
import { executeToolCall } from '../../lyapunov-contracts/src/tool-input.ts'
import {expect,test} from 'bun:test'
import {Context} from '@deepseek-ai/cordis'
import Commands from '@deepseek-ai/dsh-commands'
import JobsLocal from '@deepseek-ai/dsh-jobs-local'
import {SessionId} from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import {ToolCallId} from '@deepseek-ai/dsh-llm'
import {createScope} from '@deepseek-ai/dsh-scope'
import type {Agent} from '@deepseek-ai/dsh-agent'
import {createServer} from 'node:http'
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import * as scenePlugin from '../../scene-kit/src/plugin.ts'
import {SceneOperations} from '../../scene-kit/src/operations.ts'
import {identityTransform} from '../../lyapunov-contracts/src/types.ts'
import {solidGlb,box} from '../../scene-kit/test/glb-geometry-fixture.ts'
import {isolateProviderInstaller} from './fixtures/isolated-provider-installer.ts'
import {applyFlight} from '../../robot-workflows/src/flight-tools.ts'

test('registered HTTP command回机器Scene/CAS结果；原生Scope隔离和未知命令无ui泄漏',async()=>{
 const root=await mkdtemp(join(tmpdir(),'a08-reconcile-http-')),ctx=new Context(),routes=new Map<string,(req:Request)=>Promise<Response>>()
 const namespaces=new Set<string>(),agents=new Map<string,Agent>()
 ctx.provide('connection',{fetch:{register:(entry:{path:string;fetch:(req:Request)=>Promise<Response>})=>{routes.set(entry.path,entry.fetch);return()=>routes.delete(entry.path)}}} as never)
 ctx.provide('settings',{register:(key:string)=>{namespaces.add(key);return()=>namespaces.delete(key)},describe:()=>[...namespaces].map(ns=>({ns,value:{},revision:1})),mutate:async()=>undefined,replace:async()=>undefined} as never)
 ctx.provide('agents',{get:(id:unknown)=>agents.get(String(id))} as never)
 ctx.provide('sessionController',{resolveAgent:async(id:unknown)=>agents.has(String(id))?{agent:agents.get(String(id))}:{error:Error('SESSION_NOT_FOUND')}} as never)
 ctx.provide('sessionQuery',{observeSession:async()=>undefined} as never)
 ctx.provide('attachments',{saveImage:async()=>({}),readImage:async()=>({data:new Uint8Array()})} as never)
 ctx.provide('subprocess',{} as never)
 mountTestSessions(ctx); await ctx.plugin(SystemPrompt);await ctx.plugin(Tools); await ctx.plugin(NativeToolRegistry);await mountTestSessions(ctx);await ctx.plugin(Commands);await ctx.plugin(JobsLocal)
 let toolExecutions=0
 ctx.on('tools/execute',async(_exec,next)=>{toolExecutions++;return next()})
 for(const id of ['owned','other']){const workspace=join(root,id);await mkdir(workspace);const session=createTestSession(ctx, SessionId(id),{meta:{cwd:workspace}});agents.set(id,{id:session.id,session,ctx:createScope(ctx,{session:id}).ctx,send:()=>{},steer:()=>{},inject:()=>{}} as unknown as Agent)}
 const fakeFlightWorld={worldId:'flight-world',worldGeneration:4,appliedSceneRevision:2,sceneId:'s'}
 ctx.reflect.provide('sim',{forSession:(id:string)=>({listWorlds:async()=>id==='owned'?[fakeFlightWorld]:[]})} as never)
 applyFlight(ctx)
 await ctx.plugin(scenePlugin,{dataRoot:join(root,'data'),productRoot:join(root,'no-bundled-product')})
 const operations=(ctx.get('scene') as scenePlugin.SceneService).forSession('owned')
 const initial=await operations.create({sceneId:'s'})
 const secret='PRIVATE_MARKER_'+Math.random().toString(36).slice(2)
 await operations.scene.commit({sceneId:'s',expectedRevision:initial.revision,patch:[{op:'add',entity:{entityId:'e',name:'私有元数据测试',transform:identityTransform(),resources:[],components:{visual:{kind:'mesh'},annotation:{note:'合法用户注释',API_KEY:secret}}}}]})
 const installer=isolateProviderInstaller(root)
 const {apply}=await import('../src/plugin.ts')
 try{await apply(ctx,{dataRoot:join(root,'data'),captureRoot:join(root,'capture'),recordingRoot:join(root,'recording')});installer.assertCalled()}finally{installer.restore()}
 const actualRoute=routes.get('/api/lyapunov/command');expect(actualRoute).toBeDefined()
 const server=createServer(async(req,res)=>{try{const path=new URL(req.url??'/', 'http://localhost').pathname,handler=routes.get(path);if(!handler){res.writeHead(404);res.end();return}const buffers:Buffer[]=[];for await(const part of req)buffers.push(Buffer.from(part));const reply=await handler(new Request('http://localhost'+req.url,{method:req.method,headers:{'content-type':'application/json'},body:Buffer.concat(buffers)}));res.writeHead(reply.status,Object.fromEntries(reply.headers));res.end(Buffer.from(await reply.arrayBuffer()))}catch(error){res.writeHead(500);res.end(String(error))}})
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();if(!address||typeof address==='string')throw Error('LOCAL_SERVER_BIND_FAILED')
 const command=async(sessionId:string,name:string,input:unknown)=>{const response=await fetch(`http://127.0.0.1:${address.port}/api/lyapunov/command`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({sessionId,name,input})});return {status:response.status,body:await response.json() as any}}
 try{
  const flightURL=`http://127.0.0.1:${address.port}/api/lyapunov/flight-status?sessionId=owned&worldId=flight-world&entityId=quad&expectedGeneration=4&expectedSceneRevision=2`
  const ownerSession=agents.get('owned')!.session,eventsBefore=ownerSession.snapshotEvents().length
  const polls=await Promise.all(Array.from({length:4},()=>fetch(flightURL)))
  for(const response of polls){expect(response.status).toBe(200);expect(await response.json()).toMatchObject({status:'idle',worldId:'flight-world',generation:4})}
  expect(ownerSession.snapshotEvents().length).toBe(eventsBefore)
  expect(toolExecutions).toBe(0)
  const injected=await fetch(flightURL+'&operation=hover');expect(injected.status).toBe(200);expect(await injected.json()).toMatchObject({status:'idle'})
  expect(ownerSession.snapshotEvents().length).toBe(eventsBefore);expect(toolExecutions).toBe(0)
  expect((await fetch(flightURL.replace('sessionId=owned','sessionId=other'))).status).toBe(400)
  expect((await fetch(flightURL.replace('expectedGeneration=4','expectedGeneration=5'))).status).toBe(400)
  expect((await fetch(flightURL.replace('expectedSceneRevision=2','expectedSceneRevision=3'))).status).toBe(400)
  expect((await fetch(flightURL.replace('expectedGeneration=4','expectedGeneration=NaN'))).status).toBe(400)
  const waits:any[]=[],originalWait=ctx.jobs.wait.bind(ctx.jobs)
  ctx.jobs.wait=((...args:any[])=>{waits.push(args);return originalWait(...args as Parameters<typeof originalWait>)}) as typeof ctx.jobs.wait
  const flightInput={worldId:'flight-world',entityId:'quad',expectedGeneration:4,expectedSceneRevision:2,operation:'hover',positionM:[0,0,.35],maxDurationS:1}
  const manualFlight=await command('owned','robot_flight',flightInput);expect(manualFlight.body.kind).toBe('success');expect(waits).toHaveLength(1)
  expect(waits[0][0]).toBe(manualFlight.body.ui.jobId);expect(waits[0][2]).toBe(agents.get('owned')!.id)
  const modelFlight=await executeToolCall(ctx, {name:'robot_flight',arguments:{input:flightInput},callId:ToolCallId('model-flight-fixture'),agent:agents.get('owned'),signal:new AbortController().signal})
  expect(modelFlight.isError).toBe(false);expect(waits).toHaveLength(1)
  ctx.jobs.wait=originalWait
  const ok=await command('owned','scene_reconcile_physics',{sceneId:'s',expectedRevision:1})
  expect(ok.status).toBe(200);expect(ok.body.kind).toBe('success');expect(ok.body.ui).toMatchObject({changed:false,pending:false,worldNeedsSync:false,issues:[]})
  expect(ok.body.ui.snapshot).toMatchObject({sceneId:'s',revision:1});expect(ok.body.ui.snapshot.entities[0].entityId).toBe('e')
  expect(JSON.stringify(ok.body)).not.toContain(secret);expect(ok.body.ui.snapshot.entities[0].components.annotation.note).toBe('合法用户注释')
  const foreign=await command('other','scene_reconcile_physics',{sceneId:'s'});expect(foreign.body.ui??null).toBeNull();expect(foreign.body.kind??'error').not.toBe('success')
  const unknown=await command('owned','scene_reconcile_unknown',{sceneId:'s'});expect(unknown.body.ui??null).toBeNull();expect(unknown.body.kind??'error').not.toBe('success')
  const missing=await command('missing','scene_reconcile_physics',{sceneId:'s'});expect(missing.status).not.toBe(200)
  // 真实registered GET投影按原生Session绑定，只公开阶段/计数；未知/secret/路径字段不泄漏。
  const asset=join(root,'owned','progress.glb');await writeFile(asset,solidGlb({generator:'http-progress',nodes:[{name:'box',mesh:box()}]}))
  await operations.resources.import({path:asset,resourceId:'progress',physicalizationRequest:false})
  await operations.resources.attachPhysicalization('progress',1,{status:'pending',usage:'environment',strategy:'voxel_boxes',maxBoxes:100})
  await operations.resources.notePhysicalizationProgress('progress',1,{usage:'environment',strategy:'voxel_boxes',maxBoxes:100},{mode:'voxel',node:'box',at:'2026-10-01T00:00:00Z',facts:{stage:'prepare',boxesBeforeMerge:25,manifestPath:'/private/manifest.json',API_KEY:secret,unknownInternalSecret:secret}})
  const projection=routes.get('/api/lyapunov/resource-physics')!;expect(projection).toBeDefined()
  const projected=await projection(new Request('http://localhost/api/lyapunov/resource-physics?sessionId=owned&resourceId=progress&version=1'))
  const body=await projected.json() as any;expect(projected.status).toBe(200);expect(body.physicalization).toMatchObject({status:'pending',maxBoxes:100,progress:{facts:{stage:'prepare',boxesBeforeMerge:25}}})
  expect(JSON.stringify(body)).not.toContain(secret);expect(JSON.stringify(body)).not.toContain('/private/');expect(body.physicalization.progress.facts.manifestPath).toBeUndefined()
  expect((await projection(new Request('http://localhost/api/lyapunov/resource-physics?sessionId=other&resourceId=progress&version=1'))).status).toBe(400)
  expect((await projection(new Request('http://localhost/api/lyapunov/resource-physics?sessionId=missing&resourceId=progress&version=1'))).status).toBe(400)
  expect((await projection(new Request('http://localhost/api/lyapunov/resource-physics?sessionId=owned&resourceId=progress'))).status).toBe(400)
  // 真正的SDK工具注册与执行：当前value-schema DSL不支持数组长度关键字，
  // 3/4分量、有限数值及非零四元数仍由实际安装执行侧拒绝，拒绝不得落Scene CAS。
  const nativeCameraTool=ctx.tools.get('camera_scene_save',agents.get('owned'));expect(nativeCameraTool).toBeDefined()
  let cameraCall=0
  const invokeCamera=async(input:unknown)=>executeToolCall(ctx, {callId:ToolCallId('camera-schema-'+String(++cameraCall)),name:'camera_scene_save',agent:agents.get('owned'),arguments:{input},signal:new AbortController().signal})
  const valid={sceneId:'s',expectedRevision:(await operations.scene.snapshot('s')).revision,entityId:'camera-registry',name:'registry camera',mode:'install',installation:{referenceFrame:'world',positionM:[1,2,3],normal:[0,0,-1],up:[0,1,0],fovYDeg:65}}
  const installed=await invokeCamera(valid);expect(installed.isError).toBe(false)
  const installedQuaternion=await invokeCamera({...valid,expectedRevision:(await operations.scene.snapshot('s')).revision,entityId:'camera-registry-quaternion',installation:{referenceFrame:'world',positionM:[4,5,6],quaternionXyzw:[0,0,0,2],fovYDeg:50}})
  expect(installedQuaternion.isError).toBe(false)
  const saved=await operations.scene.snapshot('s'),camera=saved.entities.find(row=>row.entityId==='camera-registry')!
  expect(camera.transform.position).toEqual([1,2,3]);expect(camera.components.camera).toMatchObject({name:'registry camera',fovYDeg:65})
  expect(saved.entities.find(row=>row.entityId==='camera-registry-quaternion')!.transform.quaternion).toEqual([0,0,0,1])
  const invalidInstallations=[
   {positionM:[1,2]},{positionM:[1,2,3,4]},
   {normal:[0,-1]},{normal:[0,0,-1,0]},
   {up:[0,1]},{up:[0,1,0,0]},
   {normal:undefined,up:undefined,quaternionXyzw:[0,0,1]},
   {normal:undefined,up:undefined,quaternionXyzw:[0,0,0,1,0]},
   {normal:undefined,up:undefined,quaternionXyzw:[0,0,0,0]},
   {positionM:[NaN,2,3]},
  ]
  for(const invalid of invalidInstallations){
   const installation={...valid.installation,...invalid};for(const key of ['normal','up'] as const)if(installation[key]===undefined)delete installation[key]
   const rejected=await invokeCamera({...valid,expectedRevision:saved.revision,entityId:'must-not-save-'+String(cameraCall),installation})
   expect(rejected.isError).toBe(true);expect((await operations.scene.snapshot('s')).revision).toBe(saved.revision)
   expect((await operations.scene.snapshot('s')).entities.map(row=>row.entityId)).toEqual(saved.entities.map(row=>row.entityId))
  }
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}
},15000)
