import {describe,expect,test,afterEach} from 'bun:test'
import type {Context} from '@deepseek-ai/cordis'
import type {SessionId} from '@deepseek-ai/dsh-session/types'
import {startExternalInstallSession,startExternalMcpRegistrationSession} from '../src/external-install-session.ts'
import {externalMcpConfig,externalMcpRevision,saveExternalMcp,requireExternalWrite,startExternalAcquisition,externalToolsState,setExternalMcpEnabled,associateKnownBlender,externalToolManagement,applyExternalToolsHost} from '../src/external-tools-host.ts'
import {runBlenderMcpSupplyCommand,ensureBlenderMcp} from '../../../script/blender-mcp.ts'

function fixture(ok=true,wait?:Promise<void>){
 const calls:Array<{kind:string;value:unknown}>=[]
 const sessions={
  list:{getSnapshot:()=>({byId:{existing:{id:'existing',cwd:'/task',retainedBy:{mainView:1}}}})},
  create:async(opts:unknown)=>{calls.push({kind:'create',value:opts});return 'fresh-install'},
  // RC2 生命周期：binding 只在 retain 且 ready 之后存在。夹具按同一契约提供 using()，
  // 这样测试能证明产品确实等到了 ready，而不是在 retain 之前同步读 binding。
  using:async(id:string,options:{source:string},operation:(reference:unknown)=>Promise<string>|string)=>{
   calls.push({kind:'retain',value:{id,source:options.source}})
   const binding={session:{prompt:async(content:unknown,mode:unknown)=>{
    calls.push({kind:'prompt',value:{id,content,mode}})
    return ok?{ok:true}:{ok:false,error:{message:'模型未连接'}}
   }}}
   const reference={sessionId:id,binding,ready:(wait??Promise.resolve()).then(()=>binding),release:()=>calls.push({kind:'release',value:id})}
   try{return await operation(reference)}finally{reference.release()}
  },
 }

 const workspaces={list:{getSnapshot:()=>({items:[{workspaceId:'workspace',sessionIds:['existing']},{workspaceId:'sidebar-workspace',sessionIds:['sidebar-session']}]})}}
 const ctx={get:(name:string)=>name==='sessions'?sessions:name==='workspaces'?workspaces:undefined,uiWorkspace:{openSession:(id:string)=>{calls.push({kind:'open',value:id});calls.push({kind:'panel',value:null})}}} as unknown as Context
 return {ctx,calls,close:()=>calls.push({kind:'close',value:true})}
}
describe('外部工具从设置进入新会话',()=>{
 test('创建新会话、等到原生retain/ready后只向新绑定发送一次Blender英文请求，不复用已有任务',async()=>{
  const f=fixture();expect(await startExternalInstallSession(f.ctx,'blender',f.close)).toBe('fresh-install')
  expect(f.calls.map(row=>row.kind)).toEqual(['create','retain','open','panel','prompt','close','release'])
  expect(f.calls[0]!.value).toEqual({workspaceId:'workspace'})
  expect(f.calls[1]!.value).toEqual({id:'fresh-install',source:'controllerOperation'})
  expect(f.calls[4]!.value).toMatchObject({id:'fresh-install',mode:'queue',content:[{type:'text',text:expect.stringContaining('Please download and install Blender')}]})
 })
 test('Unity MCP使用配置与连接检查请求，明确第三方桥接且不把已配置当作已安装',async()=>{
  const f=fixture();await startExternalInstallSession(f.ctx,'unity-mcp',f.close)
  const prompt=JSON.stringify(f.calls.find(row=>row.kind==='prompt')!.value)
  expect(prompt).toContain('cannot by itself claim that the editor is installed or running')
  expect(prompt).toContain('third-party integration')
 })
 test('右侧标签发起安装时，新会话沿用该标签所属工作区',async()=>{
  const f=fixture();await startExternalInstallSession(f.ctx,'blender',f.close,'sidebar-session' as SessionId)
  expect(f.calls[0]!.value).toEqual({workspaceId:'sidebar-workspace'})
 })
 test('显式登记MCP把用户值带进英文请求，不硬编码服务名',async()=>{
  const f=fixture();await startExternalMcpRegistrationSession(f.ctx,'  my-server --stdio  ',f.close)
  const prompt=JSON.stringify(f.calls.find(row=>row.kind==='prompt')!.value)
  expect(prompt).toContain('my-server --stdio')
  expect(prompt).toContain('Do not invent server or tool names')
 })
 test('空MCP登记值在创建会话前拒绝',async()=>{
  const f=fixture();await expect(startExternalMcpRegistrationSession(f.ctx,'   ',f.close)).rejects.toThrow('MCP 服务名称')
  expect(f.calls).toEqual([])
 })
 test('提交失败保留设置错误处理机会，不报告完成',async()=>{
  const f=fixture(false);await expect(startExternalInstallSession(f.ctx,'blender',f.close)).rejects.toThrow('模型未连接')
  expect(f.calls.some(row=>row.kind==='close')).toBe(false)
 })
 test('未知工具不会创建会话或提交任何请求',async()=>{
  const f=fixture();await expect(startExternalInstallSession(f.ctx,'unknown-tool',f.close)).rejects.toThrow('未找到')
  expect(f.calls).toEqual([])
 })
 test('原生ready未落定前不打开或提交，落定后仅提交一次并释放临时引用',async()=>{
  let ready!:()=>void;const gate=new Promise<void>(r=>ready=r),f=fixture(true,gate)
  const operation=startExternalInstallSession(f.ctx,'blender',f.close)
  await Promise.resolve();await Promise.resolve()
  expect(f.calls.map(v=>v.kind)).toEqual(['create','retain'])
  ready();await operation
  expect(f.calls.filter(v=>v.kind==='prompt')).toHaveLength(1)
  expect(f.calls.at(-1)?.kind).toBe('release')
 })
})

describe('游客可直接配置MCP与取得权重，不依赖模型安装会话',()=>{
 test('stdio按argv配置而不拼shell，Blender端口进入原生env',()=>{
  expect(externalMcpConfig({serverName:'blender',transport:'stdio',command:'/tools/mcp-for-blender',args:['--literal','$(touch nope)'],blenderPort:9881},'/workspace')).toMatchObject({command:'/tools/mcp-for-blender',args:['--literal','$(touch nope)'],env:{BLENDER_HOST:'127.0.0.1',BLENDER_PORT:'9881'},failOnStartupError:false})
  expect(()=>externalMcpConfig({serverName:'bad.name',transport:'stdio',command:'mcp'},'/workspace')).toThrow('MCP_NAME_INVALID')
  expect(()=>externalMcpConfig({serverName:'blender',transport:'stdio',command:'mcp',blenderPort:0},'/workspace')).toThrow('BLENDER_PORT_INVALID')
 })
 test('HTTP端点秘密不进入设置表单，非法URL/transport失败关闭',()=>{
  expect(externalMcpConfig({serverName:'unity',transport:'streamable-http',url:'http://localhost:8080/mcp'},'/workspace')).toMatchObject({url:'http://localhost:8080/mcp'})
  for(const url of ['file:///tmp/mcp','https://user:secret@example.org/mcp','https://example.org/mcp?token=private'])expect(()=>externalMcpConfig({serverName:'other',transport:'sse',url},'/workspace')).toThrow('MCP_URL_INVALID')
 })
 test('Unity本地登记目录与可选更新检查进入原生子进程env，保持账户HOME与代理不变',async()=>{
  const original={serverName:'unity',transport:'stdio',command:'/tools/mcp-for-unity',args:['--transport','stdio'],env:{HOME:'/account/private',ALL_PROXY:'socks://127.0.0.1:7897',PRIVATE_TOKEN:'preserve-me'},toolCallTimeoutMs:999}
  const profile={cwd:'/workspace',patchPath:'/owned-profile/cordis.patch.yml'},entry={options:{id:'native-unity',name:'@deepseek-ai/dsh-mcp-client',config:original}}
  let next:any
  const editor={entries:()=>[entry],edit:async(_entry:unknown,change:(raw:any)=>any)=>{next=change(original)}}
  const ctx={get:(name:string)=>name==='profileContext'?profile:name==='configEditor'?editor:name==='settings'?{writable:true}:undefined} as unknown as Context
  await saveExternalMcp(ctx,{serverName:'unity',transport:'stdio',unityStatusDirectory:'/home/user/.unity-mcp',unityDisableUpdateCheck:true,expectedRevision:externalMcpRevision(profile.patchPath,entry.options.id,original)})
  expect(next).toEqual({...original,env:{...original.env,UNITY_MCP_STATUS_DIR:'/home/user/.unity-mcp',FASTMCP_CHECK_FOR_UPDATES:'off'}})
  expect(original.env).not.toHaveProperty('UNITY_MCP_STATUS_DIR')
  expect(()=>externalMcpConfig({serverName:'unity',transport:'stdio',command:'mcp',unityStatusDirectory:'.unity-mcp'},'/workspace')).toThrow('UNITY_MCP_STATUS_DIRECTORY_REQUIRED')
  expect(()=>externalMcpConfig({serverName:'other',transport:'stdio',command:'mcp',unityDisableUpdateCheck:true},'/workspace')).toThrow('UNITY_MCP_STDIO_REQUIRED')
 })
 test('静态配置事务保留参数凭据超时，语义旧revision拒绝',async()=>{
  const profile={cwd:'/workspace',patchPath:'/owned-profile/cordis.patch.yml'}
  const entry={options:{id:'native-existing',name:'@deepseek-ai/dsh-mcp-client',config:{serverName:'unity',transport:'streamable-http',url:'https://example.org/mcp?token=hidden',headers:{Authorization:'preserve-me'},toolCallTimeoutMs:999}}}
  let next:any
  const editor={entries:()=>[entry],edit:async(_entry:unknown,change:(raw:any)=>any)=>{next=change(entry.options.config)}}
  const ctx={get:(name:string)=>name==='profileContext'?profile:name==='configEditor'?editor:name==='settings'?{writable:true}:undefined} as unknown as Context
  const revision=externalMcpRevision(profile.patchPath,entry.options.id,entry.options.config)
  await saveExternalMcp(ctx,{serverName:'unity',transport:'streamable-http',expectedRevision:revision})
  expect(next).toEqual(entry.options.config)
  entry.options.config.toolCallTimeoutMs=1000
  await expect(saveExternalMcp(ctx,{serverName:'unity',transport:'streamable-http',expectedRevision:revision})).rejects.toThrow('MCP_CONFIG_CONFLICT')
  const foreign=externalMcpRevision('/other-profile/cordis.patch.yml',entry.options.id,entry.options.config)
  await expect(saveExternalMcp(ctx,{serverName:'unity',transport:'streamable-http',expectedRevision:foreign})).rejects.toThrow('MCP_CONFIG_CONFLICT')
 })
 test('静态MCP含原生jsTag或继承表达式时保守拒绝且不落盘',async()=>{
  const profile={cwd:'/workspace',patchPath:'/owned-profile/cordis.patch.yml'}
  const config:any={serverName:'blender',transport:'stdio',command:'/tools/mcp-for-blender',env:{PRIVATE:{__jsExpr:'env.FIXTURE_VALUE'}}}
  const entry={options:{id:'existing-blender',name:'@deepseek-ai/dsh-mcp-client',config}}
  let writes=0
  const editor={entries:()=>[entry],edit:async(_entry:unknown,change:(raw:any,inherited:any)=>any)=>{change(entry.options.config,{env:{BASE:{__jsExpr:'env.FIXTURE_BASE'}}});writes++}}
  const ctx={get:(name:string)=>name==='profileContext'?profile:name==='configEditor'?editor:name==='settings'?{writable:true}:undefined} as unknown as Context
  await expect(saveExternalMcp(ctx,{serverName:'blender',transport:'stdio',expectedRevision:externalMcpRevision(profile.patchPath,entry.options.id,config)})).rejects.toThrow('MCP_COMPLEX_CONFIG_EDIT_NATIVE')
  config.env={PRIVATE:'keep-literal'}
  await expect(saveExternalMcp(ctx,{serverName:'blender',transport:'stdio',expectedRevision:externalMcpRevision(profile.patchPath,entry.options.id,config)})).rejects.toThrow('MCP_COMPLEX_CONFIG_EDIT_NATIVE')
  expect(writes).toBe(0);expect(config.env.PRIVATE).toBe('keep-literal')
 })
 test('已有Blender端口空保存保留，静态编辑只改显式端口并保留私人env',async()=>{
  const profile={cwd:'/workspace',patchPath:'/owned-profile/cordis.patch.yml'}
  const entry={options:{id:'existing-blender',name:'@deepseek-ai/dsh-mcp-client',config:{serverName:'blender',transport:'stdio',command:'/tools/mcp-for-blender',env:{BLENDER_PORT:'9988',PRIVATE_TOKEN:'keep'}}}}
  let next:any
  const editor={entries:()=>[entry],edit:async(_entry:unknown,change:(raw:any)=>any)=>{next=change(entry.options.config)}}
  const ctx={get:(name:string)=>name==='profileContext'?profile:name==='configEditor'?editor:name==='settings'?{writable:true}:undefined} as unknown as Context
  const revision=externalMcpRevision(profile.patchPath,entry.options.id,entry.options.config)
  await saveExternalMcp(ctx,{serverName:'blender',transport:'stdio',expectedRevision:revision})
  expect(next.env).toEqual({BLENDER_PORT:'9988',PRIVATE_TOKEN:'keep'})
  await saveExternalMcp(ctx,{serverName:'blender',transport:'stdio',blenderPort:9989,expectedRevision:revision})
  expect(next.env).toMatchObject({BLENDER_PORT:'9989',PRIVATE_TOKEN:'keep'})
  expect(entry.options.config.env.BLENDER_PORT).toBe('9988')
 })
 test('锁定桥接供给预取消不写入；实际供给子进程组取消后真实退出，不碰既有编辑器',async()=>{
  const before=new AbortController();before.abort()
  await expect(ensureBlenderMcp({signal:before.signal})).rejects.toThrow()
  const controller=new AbortController()
  const started=Date.now(),run=runBlenderMcpSupplyCommand(process.execPath,['-e',"const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit'});console.log('owned-child='+c.pid);setInterval(()=>{},1000)"],{signal:controller.signal})
  setTimeout(()=>controller.abort(),250)
  const outcome=await run
  expect(outcome.code).toBe(130);expect(outcome.stderr).toContain('BLENDER_MCP_CANCELLED')
  expect(Date.now()-started).toBeLessThan(5000)
  const childPid=Number(/owned-child=(\d+)/.exec(outcome.stdout)?.[1]);expect(childPid).toBeGreaterThan(0)
  if(process.platform==='linux'){
   let childState:string|undefined;try{childState=await readFile(`/proc/${childPid}/status`,'utf8')}catch{}
   expect(childState===undefined||/State:\s+Z\b/.test(childState)).toBe(true)
  }
 })
 test('写入前按原生文件策略拒绝read-only、未知策略与工作区外目录',()=>{
  const ctx=(mode:string)=>({get:(name:string)=>name==='sandboxPolicy'?{resolve:()=>({mode,workspaceRoot:'/task',networkAccess:false})}:undefined}) as unknown as Context
  expect(()=>requireExternalWrite(ctx('read-only'),undefined,'/task/model')).toThrow('EXTERNAL_POLICY_READ_ONLY')
  expect(()=>requireExternalWrite(ctx('unknown'),undefined,'/task/model')).toThrow('EXTERNAL_POLICY_READ_ONLY')
  expect(()=>requireExternalWrite(ctx('workspace-write'),undefined,'/outside/model')).toThrow('EXTERNAL_POLICY_OUTSIDE_WRITABLE')
  expect(()=>requireExternalWrite(ctx('workspace-write'),undefined,'/task/model')).not.toThrow()
  expect(()=>requireExternalWrite({get:()=>undefined} as unknown as Context,undefined,'/task/model')).toThrow('EXTERNAL_POLICY_UNAVAILABLE')
 })
 test('镜像计划仍固定原始 hf argv；没有原生地区的独立入口不继承环境中的官方端点',async()=>{
  const { downloadPlan, HF_DEFAULT_MIRROR }=await import('../../../script/creative-tools-catalog.ts')
  const plan=downloadPlan('da3',{endpoint:HF_DEFAULT_MIRROR,localDir:'/task/models/da3'})
  expect(plan).toMatchObject({argv:['hf','download','depth-anything/DA3-BASE','--revision','f4a6c9b3c95e41c82048423d3493a81ec3fa810e','config.json','model.safetensors','--local-dir','/task/models/da3'],env:{HF_ENDPOINT:'https://hf-mirror.com'}})
 })
 test('原生模型作业在两区按相同 revision 下载，来源变更后拒绝过期请求，跨区重定向不会触达目标',async()=>{
  const {createHash}=await import('node:crypto')
  const box=await mkdtemp(join(tmpdir(),'creative-model-region-'))
  const oldFetch=globalThis.fetch,old=process.env.HF_ENDPOINT,oldToken=process.env.HF_TOKEN
  const revision='f4a6c9b3c95e41c82048423d3493a81ec3fa810e',calls:string[]=[]
  const rows=['config.json','model.safetensors'].map(path=>({type:'file',path,lfs:{oid:createHash('sha256').update(path).digest('hex'),size:path.length}}))
  let region:'en_US'|'zh_CN'|undefined
  let done!:Promise<{status:string;detail:string}>
  let redirect:string|undefined
  const ctx={get:(name:string)=>name==='sandboxPolicy'?{resolve:()=>({mode:'danger-full-access',workspaceRoot:box})}
   :name==='settings'&&region?{describe:()=>[{ns:'lyapunov-preferences',value:{downloadRegion:region}}]}
   :name==='jobs'?{start:(spec:any)=>{done=spec.run({append:()=>{},updateProgress:()=>{}}).done;return 'external-install-1'}}:undefined} as unknown as Context
  try{
   process.env.HF_ENDPOINT='https://huggingface.co'
   process.env.HF_TOKEN='synthetic-credential-do-not-forward'
   globalThis.fetch=(async(url:any,init?:RequestInit)=>{
    const u=new URL(String(url));calls.push(u.origin)
    expect(init?.redirect).toBe('manual')
    if(u.pathname.includes('/revision/'))return Response.json({sha:revision})
    if(u.pathname.includes('/tree/'))return Response.json(rows)
    if(redirect)return new Response(null,{status:308,headers:{location:redirect+'/no-fallback?token=fixture-secret'}})
    return new Response(u.pathname.split('/').at(-1)!)
   }) as typeof fetch
   for(const [selected,origin] of [[undefined,'https://hf-mirror.com'],['zh_CN','https://hf-mirror.com'],['en_US','https://huggingface.co']] as const){
    region=selected
    const localDir=join(box,selected??'legacy')
    calls.length=0
    expect(await startExternalAcquisition(ctx,{id:'da3',localDir,expectedRegion:selected})).toBe('external-install-1')
    region=selected==='en_US'?'zh_CN':'en_US'
    expect((await done).status).toBe('completed')
    expect(calls).toEqual(Array(4).fill(origin))
    expect(await readFile(join(localDir,'model.safetensors'),'utf8')).toBe('model.safetensors')
    if(selected){
     await expect(startExternalAcquisition(ctx,{id:'da3',localDir,expectedRegion:selected})).rejects.toThrow('EXTERNAL_REGION_CHANGED')
     expect(calls).toHaveLength(4)
    }
   }
   for(const selected of ['zh_CN','en_US'] as const){
    region=selected
    redirect=selected==='zh_CN'?'https://huggingface.co':'https://hf-mirror.com'
    calls.length=0
    await startExternalAcquisition(ctx,{id:'da3',localDir:join(box,'redirect-'+region)})
    const failure=await done
    expect(failure.status).toBe('failed')
    expect(failure.detail).toContain('No cross-region fallback')
    expect(failure.detail).not.toContain('fixture-secret')
    expect(failure.detail).not.toContain('synthetic-credential')
    expect(calls).toHaveLength(3)
    expect(calls).not.toContain(redirect)
   }
  }finally{
   globalThis.fetch=oldFetch
   if(old===undefined)delete process.env.HF_ENDPOINT;else process.env.HF_ENDPOINT=old
   if(oldToken===undefined)delete process.env.HF_TOKEN;else process.env.HF_TOKEN=oldToken
   await rm(box,{recursive:true,force:true})
  }
 })
 test('模型安装请求与当前地区显示的模型卡一致',async()=>{
  const {externalToolOption}=await import('../src/external-tools.ts')
  for(const [region,origin] of [['zh_CN','https://hf-mirror.com'],['en_US','https://huggingface.co']] as const){
   const f=fixture();await startExternalInstallSession(f.ctx,'da3',f.close,undefined,region)
   const prompt=JSON.stringify(f.calls.find(row=>row.kind==='prompt')!.value)
   expect(prompt).toContain('Use only '+origin)
   expect(externalToolOption('da3',region).source).toBe(origin+'/depth-anything/DA3-BASE')
  }
 })
})


// 本轮配置迁移走实际 RC2 built Cordis/Loader/Profile/ConfigEditor，不注册 Settings 替身。
import { Context as NativeContext } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import Settings from '@deepseek-ai/dsh-settings'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeMcp from '@deepseek-ai/dsh-mcp-client'
import NativeSkills from '@deepseek-ai/dsh-skill'
import {createScope} from '@deepseek-ai/dsh-scope'
import {createServer} from 'node:http'
import type {AddressInfo} from 'node:net'
import { initProfile, mountRootInclude, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import { mkdir, mkdtemp, readFile, writeFile, rm, realpath, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as ShellPreferences from '../src/preferences-host.ts'
import * as WorkspacePreferences from '../../lyapunov-workspace/src/preferences-host.ts'
import { defaultPreferences, PREFERENCES_NAMESPACE } from '../src/preferences.ts'
import { workspaceDefaults, WORKSPACE_PREFERENCES } from '../../lyapunov-workspace/src/preferences.ts'

const ownedContexts: NativeContext[] = [], ownedHomes: string[] = []
afterEach(async () => {
 for (const ctx of ownedContexts.splice(0)) await ctx.fiber.dispose()
 for (const home of ownedHomes.splice(0)) await rm(home, { recursive: true, force: true })
})

async function preferencesFixture(input: { legacy?: string; overrides?: object[]; built?: boolean } = {}) {
 const home = await realpath(await mkdtemp(join(tmpdir(), 'lyapunov-rc2-config-')))
 ownedHomes.push(home)
 const dir = join(home, 'profile'), bundle = join(dir, 'node_modules', 'test-preferences-bundle')
 initProfile(dir, ['test-preferences-bundle'])
 await mkdir(bundle, { recursive: true })
 await symlink(resolve(import.meta.dirname, '../../../node_modules'), join(home, 'node_modules'), 'dir')
 await writeFile(join(home, 'package.json'), '{"name":"test-preferences-installation"}\n')
 await writeFile(join(bundle, 'package.json'), JSON.stringify({ name: 'test-preferences-bundle', version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
 await writeFile(join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [
  { id: 'config-editor', name: 'cordis:test-editor' },
  { id: 'settings', name: 'cordis:test-settings' },
  { id: PREFERENCES_NAMESPACE, name: input.built ? pathToFileURL(Bun.resolveSync('@lyapunov/shell/preferences', resolve(import.meta.dirname, '../../..'))).href : 'cordis:test-shell-preferences' },
  { id: WORKSPACE_PREFERENCES, name: input.built ? pathToFileURL(Bun.resolveSync('@lyapunov/workspace/preferences', resolve(import.meta.dirname, '../../..'))).href : 'cordis:test-workspace-preferences' },
 ] }]))
 await writeFile(join(dir, 'cordis.yml'), '[]\n')
 await writeFile(join(dir, 'cordis.patch.yml'), JSON.stringify(input.overrides ?? []))
 if (input.legacy !== undefined) await writeFile(join(home, 'settings.yaml'), input.legacy)
 const profile: ProfileContext = { name: 'test-preferences', startedBundles: ['test-preferences-bundle'], dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor: join(home, 'package.json'), cwd: home, home, overlayPaths: [], telemetryDisabledEnv: undefined }
 const start = async () => {
  const ctx = new NativeContext()
  ownedContexts.push(ctx)
  ctx.baseUrl = pathToFileURL(dir).href + '/'
  const errors: string[] = []
  ctx.logger.exporter({ export: message => { if (message.type === 'error') errors.push(message.args.map(String).join(' ')) } })
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, { include: Include, 'test-editor': ConfigEditor, 'test-settings': Settings, 'test-shell-preferences': ShellPreferences, 'test-workspace-preferences': WorkspacePreferences })
  ctx.provide('profileContext', profile)
  await mountRootInclude(ctx, join(dir, 'cordis.yml'), readProfilePatches('dsh', profile))
  await ctx.loader.await()
  if (input.built && errors.length) throw new Error(errors.join('\n'))
  for (const entry of ctx.configEditor.entries()) await entry.fiber?.await()
  return ctx
 }
 const view = (ctx: NativeContext, namespace: string) => {
  const row = ctx.settings.describe().find(row => row.ns === namespace)
  if (!row) throw Error(`原生 Config 表单不存在：${namespace}`)
  return row
 }
 return { ctx: await start(), start, home, profile, view }
}

test('原生静态MCP新增与已有更新真实事务，旧revision与跨profile拒绝',async()=>{
 const server=createServer(async(request,response)=>{
  if(request.method!=='POST'){response.writeHead(405);response.end();return}
  let body='';for await(const chunk of request)body+=String(chunk)
  const rpc=JSON.parse(body)
  if(rpc.id===undefined){response.writeHead(202);response.end();return}
  const result=rpc.method==='initialize'?{protocolVersion:rpc.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'local-fixture',version:'1.0'}}:rpc.method==='tools/list'?{tools:[{name:'read_fixture',description:'Read the local MCP fixture, not a real editor.',inputSchema:{type:'object',properties:{}}}]}:{content:[{type:'text',text:'fixture'}]}
  response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify({jsonrpc:'2.0',id:rpc.id,result}))
 })
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r))
 const url=`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,h=await preferencesFixture()
 h.ctx.provide('systemPrompt',{tools:()=>()=>{},section:()=>()=>{},getSectionOrder:()=>0} as never)
 await h.ctx.plugin(ToolRuntime); await h.ctx.plugin(NativeToolRegistry)
 await h.ctx.plugin(NativeSkills)
 const removeSkill=h.ctx.skills.register({name:'fixture-skill',description:'A native registered skill',content:'Not loaded by this test',source:'runtime',provider:'test-owned'})
 try{
  await saveExternalMcp(h.ctx,{serverName:'fixture',transport:'streamable-http',url,expectedRevision:null})
  expect(h.ctx.tools.getAll().map(v=>v.name)).toContain('mcp__fixture__read_fixture')
  const actual=await externalToolsState(h.ctx)
  expect(actual.mcp.find(v=>v.serverName==='fixture')).toMatchObject({status:'connected',tools:['mcp__fixture__read_fixture'],detail:null,currentScope:true,owner:'Native profile / 原生 profile',configLocation:h.profile.patchPath})
  expect(actual.skills).toContainEqual({name:'fixture-skill',description:'A native registered skill',provider:'test-owned',source:'runtime',path:null,modelInvocable:true,userInvocable:true,toolVisible:false,currentScope:false})
  expect(actual.skillsComplete).toBe(true);removeSkill()
  expect((await externalToolsState(h.ctx)).skills).toEqual([])
  const row=actual.mcp.find(v=>v.serverName==='fixture')!
  expect(h.ctx.settings.describe().some(v=>v.ns===row.id)).toBe(false)
  await saveExternalMcp(h.ctx,{serverName:'fixture',transport:'streamable-http',expectedRevision:row.revision??undefined})
  const stale=row.revision!
  await saveExternalMcp(h.ctx,{serverName:'fixture',transport:'streamable-http',url:url+'/changed',expectedRevision:stale})
  const changed=(await externalToolsState(h.ctx)).mcp.find(v=>v.serverName==='fixture')!
  expect(changed.url).toBe(url+'/changed')
  expect(changed.revision).not.toBe(stale)
  const saved=await readFile(h.profile.patchPath,'utf8')
  await expect(saveExternalMcp(h.ctx,{serverName:'fixture',transport:'streamable-http',url,expectedRevision:stale})).rejects.toThrow('MCP_CONFIG_CONFLICT')
  expect(await readFile(h.profile.patchPath,'utf8')).toBe(saved)
  const foreign=externalMcpRevision('/other-profile/cordis.patch.yml',changed.id,h.ctx.configEditor.entries().find(e=>e.options.id===changed.id)!.options.config)
  await expect(saveExternalMcp(h.ctx,{serverName:'fixture',transport:'streamable-http',expectedRevision:foreign})).rejects.toThrow('MCP_CONFIG_CONFLICT')
  expect(await readFile(h.profile.patchPath,'utf8')).toBe(saved)
  const persisted=await readFile(h.profile.patchPath,'utf8')
  expect(persisted).toContain('@deepseek-ai/dsh-mcp-client')
  expect(persisted).toContain('lyapunov-external-mcp-fixture')
  await h.ctx.plugin(NativeMcp,{transport:'streamable-http',serverName:'duplicate',url,toolCallTimeoutMs:1000,headers:{},failOnStartupError:false})
  await expect(saveExternalMcp(h.ctx,{serverName:'duplicate',transport:'streamable-http',url,expectedRevision:null})).rejects.toThrow()
  expect(await readFile(h.profile.patchPath,'utf8')).toBe(persisted)
  expect(h.ctx.tools.getAll().map(v=>v.name)).toContain('mcp__fixture__read_fixture')
  // A real native scoped MCP shadows the profile name. The agent below is
  // only a scope identity fixture, not a running model or an AgentLoop claim.
  const agent:any={},scope=createScope(h.ctx,agent);Object.assign(agent,{ctx:scope.ctx,session:{header:{cwd:h.profile.cwd}}})
  h.ctx.provide('agents',{get:()=>agent} as never)
  const host=new NativeMcp.McpClientHost(scope.ctx.isolate('mcpClientHost'))
  await host.mount(NativeMcp.Config({transport:'streamable-http',serverName:'fixture',url,toolCallTimeoutMs:1000,headers:{},failOnStartupError:false})).ready
  const scopedRead=await externalToolsState(h.ctx,'scope-identity-fixture')
  expect(scopedRead.mcp.find(v=>v.id===row.id)).toMatchObject({status:'configured',currentScope:false,tools:[]})
  expect(scopedRead.mcp.find(v=>v.transport==='scope-owned'&&v.serverName==='fixture')).toMatchObject({status:'connected',currentScope:true,tools:['mcp__fixture__read_fixture'],owner:'Current native scope / 当前原生作用域'})
 }finally{await h.ctx.fiber.dispose();await new Promise<void>(r=>server.close(()=>r()))}
},20000)

describe('RC2 原生偏好 Config/profile 事务', () => {
 test('下载区域采用独立原生偏好，拒绝非法值，保留热更新及 profile 隔离', async () => {
  const h = await preferencesFixture()
  const scope = PREFERENCES_NAMESPACE
  const before = h.ctx.configEditor.entries().find(row => row.options.id === scope)!.fiber
  expect(ShellPreferences.readDownloadRegion(h.ctx)).toBe('en_US')
  await h.ctx.settings.mutate(scope, [{ op: 'set', path: ['downloadRegion'], value: 'zh_CN' }], h.view(h.ctx, scope).revision)
  expect(ShellPreferences.readDownloadRegion(h.ctx)).toBe('zh_CN')
  expect(h.ctx.configEditor.entries().find(row => row.options.id === scope)!.fiber).toBe(before)
  await expect(h.ctx.settings.mutate(scope, [{ op: 'set', path: ['downloadRegion'], value: 'invalid' }], h.view(h.ctx, scope).revision)).rejects.toThrow()
  expect(ShellPreferences.readDownloadRegion(h.ctx)).toBe('zh_CN')
  await h.ctx.settings.update(scope, { agentSound: false }, h.view(h.ctx, scope).revision)
  await h.ctx.fiber.dispose()
  const reopened = await h.start()
  expect(ShellPreferences.readDownloadRegion(reopened)).toBe('zh_CN')
  expect(h.view(reopened, scope).value).toMatchObject({ agentSound: false, downloadRegion: 'zh_CN' })
  expect(ShellPreferences.readDownloadRegion((await preferencesFixture()).ctx)).toBe('en_US')
  await reopened.settings.mutate(scope, [{ op: 'unset', path: ['downloadRegion'] }], h.view(reopened, scope).revision)
  expect(ShellPreferences.readDownloadRegion(reopened)).toBe('en_US')
 })

 test('产品两个真实built exports通过Loader生成可写原生表单并重开', async () => {
  const h = await preferencesFixture({ built: true })
  const shell = h.view(h.ctx, PREFERENCES_NAMESPACE)
  await h.ctx.settings.update(PREFERENCES_NAMESPACE, { backgroundOnly: false }, shell.revision)
  const workspace = h.view(h.ctx, WORKSPACE_PREFERENCES)
  await h.ctx.settings.update(WORKSPACE_PREFERENCES, { terminalFontFamily: 'built font', terminalFontSize: 18 }, workspace.revision)
  await h.ctx.fiber.dispose()
  const reopened = await h.start()
  expect(h.view(reopened, PREFERENCES_NAMESPACE).value).toMatchObject({ backgroundOnly: false })
  expect(h.view(reopened, WORKSPACE_PREFERENCES).value).toMatchObject({ terminalFontFamily: 'built font', terminalFontSize: 18 })
  expect(h.view(reopened, PREFERENCES_NAMESPACE).autoGenerate).toBe(false)
  expect(h.view(reopened, WORKSPACE_PREFERENCES).autoGenerate).toBe(false)
 })
 test('投影原字段与默认值，热写入保留 fibre，重开读回字体/声音/主题/快捷键', async () => {
  const h = await preferencesFixture()
  expect(h.view(h.ctx, PREFERENCES_NAMESPACE).value).toEqual(defaultPreferences)
  expect(h.view(h.ctx, WORKSPACE_PREFERENCES).value).toEqual(workspaceDefaults)
  const shellEntry = h.ctx.configEditor.entries().find(row => row.options.id === PREFERENCES_NAMESPACE)!
  const before = shellEntry.fiber
  const shell = h.view(h.ctx, PREFERENCES_NAMESPACE)
  await h.ctx.settings.update(PREFERENCES_NAMESPACE, { agentSound: false, agentSoundId: 'nope-03', themePalette: 'native', shortcuts: { newSession: 'ctrl+alt+n' } }, shell.revision)
  const workspace = h.view(h.ctx, WORKSPACE_PREFERENCES)
  await h.ctx.settings.update(WORKSPACE_PREFERENCES, { autoSave: false, editorFontFamily: 'Noto Sans Mono CJK SC', editorFontSize: 19, terminalFontFamily: 'DejaVu Sans Mono', autoSaveDelayMs: 920 }, workspace.revision)
  expect(shellEntry.fiber).toBe(before)
  expect(h.view(h.ctx, WORKSPACE_PREFERENCES).value).toMatchObject({ autoSave: false, editorFontFamily: 'Noto Sans Mono CJK SC', editorFontSize: 19, autoSaveDelayMs: 920 })
  await h.ctx.fiber.dispose()
  const reopened = await h.start()
  expect(h.view(reopened, PREFERENCES_NAMESPACE).value).toMatchObject({ agentSound: false, agentSoundId: 'nope-03', shortcuts: { newSession: 'ctrl+alt+n' } })
  expect(h.view(reopened, WORKSPACE_PREFERENCES).value).toMatchObject({ autoSave: false, editorFontFamily: 'Noto Sans Mono CJK SC', editorFontSize: 19, terminalFontFamily: 'DejaVu Sans Mono', autoSaveDelayMs: 920 })
 })
 test('旧 lyaup 值按官方 import/rename迁移；canonical与显式profile字段优先', async () => {
  const h = await preferencesFixture({ legacy: 'lyaup-preferences:\n  agentSound: false\n  agentSoundId: nope-03\n  backgroundOnly: false\nlyapunov-preferences:\n  agentSound: true\nlyaup-workspace:\n  autoSave: false\n  editorFontFamily: 旧中文字体\n  editorFontSize: 21\nlyapunov-workspace:\n  editorFontSize: 17\n', overrides: [
   { id: PREFERENCES_NAMESPACE, name: 'cordis:test-shell-preferences', config: { agentSound: false } },
   { id: WORKSPACE_PREFERENCES, name: 'cordis:test-workspace-preferences', config: { editorFontSize: 23, terminalFontFamily: '新终端字体' } },
  ] })
  for (let attempt = 0; attempt < 200 && ((h.view(h.ctx, PREFERENCES_NAMESPACE).value as typeof defaultPreferences).agentSoundId !== 'nope-03' || (h.view(h.ctx, WORKSPACE_PREFERENCES).value as typeof workspaceDefaults).editorFontFamily !== '旧中文字体'); attempt++) await new Promise(resolve => setTimeout(resolve, 10))
  expect(h.view(h.ctx, PREFERENCES_NAMESPACE).value).toMatchObject({ agentSound: false, agentSoundId: 'nope-03', backgroundOnly: false })
  expect(h.view(h.ctx, WORKSPACE_PREFERENCES).value).toMatchObject({ autoSave: false, editorFontFamily: '旧中文字体', editorFontSize: 23, terminalFontFamily: '新终端字体' })
  const archived = await readFile(join(h.home, 'settings.yaml.imported'), 'utf8')
  expect(archived).toContain('lyaup-preferences:')
  expect(archived).toContain('lyaup-workspace:')
  await expect(readFile(join(h.home, 'settings.yaml'), 'utf8')).rejects.toThrow()
  await h.ctx.fiber.dispose()
  const reopened = await h.start()
  expect(h.view(reopened, WORKSPACE_PREFERENCES).value).toMatchObject({ editorFontFamily: '旧中文字体', editorFontSize: 23 })
 })
 test('仅canonical旧文档也不覆盖较新的显式profile用户字段', async () => {
  const h = await preferencesFixture({ legacy: 'lyapunov-preferences:\n  agentSound: true\n  errors: true\nlyapunov-workspace:\n  autoSave: false\n  editorFontSize: 17\n', overrides: [
   { id: PREFERENCES_NAMESPACE, name: 'cordis:test-shell-preferences', config: { agentSound: false } },
   { id: WORKSPACE_PREFERENCES, name: 'cordis:test-workspace-preferences', config: { editorFontSize: 24 } },
  ] })
  for (let attempt = 0; attempt < 200 && (!(h.view(h.ctx, PREFERENCES_NAMESPACE).value as typeof defaultPreferences).errors || (h.view(h.ctx, WORKSPACE_PREFERENCES).value as typeof workspaceDefaults).autoSave); attempt++) await new Promise(resolve => setTimeout(resolve, 10))
  expect(h.view(h.ctx, PREFERENCES_NAMESPACE).value).toMatchObject({ agentSound: false, errors: true })
  expect(h.view(h.ctx, WORKSPACE_PREFERENCES).value).toMatchObject({ editorFontSize: 24, autoSave: false })
  expect(await readFile(join(h.home, 'settings.yaml.imported'), 'utf8')).toContain('lyapunov-preferences:')
 })
 test('拒绝旧revision和非法组合后patch与权威值不变，unset回原生默认', async () => {
  const h = await preferencesFixture()
  const original = h.view(h.ctx, WORKSPACE_PREFERENCES)
  await h.ctx.settings.update(WORKSPACE_PREFERENCES, { editorFontSize: 20 }, original.revision)
  const before = await readFile(h.profile.patchPath, 'utf8')
  await expect(h.ctx.settings.update(WORKSPACE_PREFERENCES, { editorFontSize: 22 }, original.revision)).rejects.toMatchObject({ code: 'SETTINGS_CONFLICT' })
  expect(await readFile(h.profile.patchPath, 'utf8')).toBe(before)
  const fresh = h.view(h.ctx, WORKSPACE_PREFERENCES)
  await expect(h.ctx.settings.update(WORKSPACE_PREFERENCES, { editorFontFamily: 'bad\nfont' }, fresh.revision)).rejects.toThrow('字体名称')
  await expect(h.ctx.settings.update(WORKSPACE_PREFERENCES, { shortcuts: { fileOpen: 'mod+k', panelClose: 'mod+k' } }, fresh.revision)).rejects.toThrow('同一快捷键')
  expect(await readFile(h.profile.patchPath, 'utf8')).toBe(before)
  await h.ctx.settings.mutate(WORKSPACE_PREFERENCES, [{ op: 'unset', path: ['editorFontSize'] }], fresh.revision)
  expect(h.view(h.ctx, WORKSPACE_PREFERENCES).value).toMatchObject({ editorFontSize: workspaceDefaults.editorFontSize })
 })
})

describe('插件市场只委托原生启用与真实scope读数',()=>{
 test('自动关联只认明确原端口/可靠供给，已有server重复幂等，两个候选拒猜',async()=>{
  const config={serverName:'custom-blender',transport:'stdio',command:'/tools/mcp-for-blender'}
  const rows=[{options:{name:'@deepseek-ai/dsh-mcp-client',config}}]
  const ctx={get:(name:string)=>name==='configEditor'?{entries:()=>rows}:undefined} as unknown as Context
  expect(await associateKnownBlender(ctx,{})).toBe('existing');expect(await associateKnownBlender(ctx,{LYAPUNOV_BLENDER_MCP_PORT:'9988'})).toBe('existing')
  rows.push({options:{name:'@deepseek-ai/dsh-mcp-client',config:{...config,serverName:'second'}}})
  expect(await associateKnownBlender(ctx,{LYAPUNOV_BLENDER_MCP_PORT:'9988'})).toBe('ambiguous')
  rows.splice(0)
  expect(await associateKnownBlender(ctx,{})).toBe('unknown');expect(await associateKnownBlender(ctx,{LYAPUNOV_BLENDER_MCP_PORT:'9876-shell'})).toBe('unknown')
 })
 test('只切换已登记MCP，原manager只读/失败结果保留，不改变别的插件',async()=>{
  const calls:any[]=[]
  const manager={listPlugins:async()=>[{entryId:'native-blender',moduleName:'@deepseek-ai/dsh-mcp-client'},{entryId:'other',moduleName:'not-mcp'}],setPluginEnabled:async(id:unknown,enabled:boolean)=>{calls.push({id,enabled});return {status:'failed',error:{code:'unaddressable'}}}}
  const ctx={get:(name:string)=>name==='pluginManager'?manager:undefined} as unknown as Context
  await expect(setExternalMcpEnabled(ctx,{id:'native-blender',enabled:false})).rejects.toThrow('unaddressable')
  expect(calls).toEqual([{id:'native-blender',enabled:false}])
  await expect(setExternalMcpEnabled(ctx,{id:'other',enabled:true})).rejects.toThrow('MCP_ENABLE_TARGET_INVALID')
  expect(calls).toHaveLength(1)
 })
 test('MCP public projection保留来源和明确端口，秘密env/header/URL查询不外发；无server不伪connected',async()=>{
  const ctx=new NativeContext();ownedContexts.push(ctx)
  ctx.provide('systemPrompt',{tools:()=>()=>{},section:()=>()=>{},getSectionOrder:()=>0} as never);await ctx.plugin(ToolRuntime);await ctx.plugin(NativeToolRegistry)
  const config={serverName:'blender',transport:'stdio',command:'/tools/mcp-for-blender',args:['--token','super-private-arg'],env:{PRIVATE_TOKEN:'secret-body',BLENDER_PORT:'9991'},headers:{Authorization:'Bearer super-secret'},url:'https://example.test/mcp?token=url-secret'}
  ctx.provide('configEditor',{entries:()=>[{id:'include:native-blender',disabled:false,options:{id:'native-blender',name:'@deepseek-ai/dsh-mcp-client',config}}]} as never)
  ctx.provide('profileContext',{patchPath:'/not-existing-profile/cordis.patch.yml'} as never)
  const read=await externalToolsState(ctx),row=read.mcp[0]!
  expect(row).toMatchObject({status:'configured',tools:[],currentScope:false,port:9991,integration:'blender',commandLocation:'/tools/mcp-for-blender',configLocation:'/not-existing-profile/cordis.patch.yml'})
  const output=JSON.stringify(read)
  for(const secret of ['super-private-arg','secret-body','super-secret','url-secret'])expect(output).not.toContain(secret)
  expect(row.url).toBe('https://example.test/mcp');expect(read.associations?.[0]).toMatchObject({status:'associated',serverName:'blender'})
 })
})


test('软件官方下载沿原native Jobs提交静态argv，成功只代表页面交付；失败和取消不假安装',async()=>{
 const {default:NativeJobs}=await import('@deepseek-ai/dsh-jobs-local'),{JobId}=await import('@deepseek-ai/dsh-jobs')
 for(const mode of ['accepted','failed','cancelled'] as const){
  const ctx=new NativeContext();await ctx.plugin(NativeJobs);const releaseController=ctx.jobs.attachController('official-download-fixture'),calls:any[]=[]
  let finish!:(value:{exitCode:number|null;signal:null})=>void
  ctx.provide('subprocess',{resolveExecutable:async(name:string)=>'/fixture/'+name,spawn:(spec:any)=>{calls.push(spec);const done=new Promise<{exitCode:number|null;signal:null}>(resolve=>{finish=resolve});spec.signal.addEventListener('abort',()=>finish({exitCode:130,signal:null}),{once:true});return {done,collected:{}}}} as never)
  try{
   const id=JobId(await startExternalAcquisition(ctx,{id:'blender'}));expect(calls).toHaveLength(1)
   expect(calls[0].argv.at(-1)).toBe('https://www.blender.org/download/');expect(calls[0].argv[0]).toStartWith('/fixture/');expect(calls[0]).not.toHaveProperty('shell')
   expect(ctx.jobs.get(id).kind).toBe('external-install')
   if(mode==='cancelled')ctx.jobs.kill(id,undefined,'Explicit fixture cancellation');else finish({exitCode:mode==='accepted'?0:19,signal:null})
   const result=await ctx.jobs.wait(id,3000)
   expect(result.status).toBe(mode==='accepted'?'completed':mode==='failed'?'failed':'killed')
   const output=ctx.jobs.readAt(id,0).chunks.map(row=>row.text).join(' ')
   expect(output).toContain('https://www.blender.org/download/');expect(output).not.toContain('Software installed')
   if(mode==='accepted')expect(result.detail).toContain('not installed automatically')
   if(mode==='failed')expect(result.detail).toContain('19')
  }finally{releaseController();await ctx.fiber.dispose()}
 }
})


test('自然语言原生catalog工具复用实际版本探测的软件，不开URL、不重复下载；Job读回不能假安装',async()=>{
 const {default:NativeJobs}=await import('@deepseek-ai/dsh-jobs-local'),{SessionId}=await import('@deepseek-ai/dsh-session')
 const home=await realpath(await mkdtemp(join(tmpdir(),'lyapunov-external-native-')));ownedHomes.push(home)
 const binary=join(home,'blender');await writeFile(binary,'#!/bin/sh\nprintf "Blender test-version\\n"\n',{mode:0o755})
 const old=process.env.BLENDER_EXECUTABLE;process.env.BLENDER_EXECUTABLE=binary
 const ctx=new NativeContext();ownedContexts.push(ctx)
 ctx.provide('systemPrompt',{tools:()=>()=>{},section:()=>()=>{},getSectionOrder:()=>0} as never);await ctx.plugin(ToolRuntime);await ctx.plugin(NativeToolRegistry);await ctx.plugin(NativeJobs)
 const id=SessionId('native-catalog-session'),agent={id,ctx};ctx.jobs.attachController('native-catalog-fixture');ctx.provide('agents',{get:(value:unknown)=>String(value)===String(id)?agent:undefined} as never)
 ctx.provide('connection',{fetch:{register:()=>()=>{}}} as never)
 let spawned=0;ctx.provide('subprocess',{resolveExecutable:async()=>null,spawn:()=>{spawned++;throw Error('Unexpected acquisition')}} as never)
 try{
  applyExternalToolsHost(ctx)
  expect(ctx.tools.getAll().some(v=>v.name==='external_tool_management')).toBe(true);expect(JSON.stringify(ctx.tools.getAll().find(v=>v.name==='external_tool_management'))).toContain('unity-mcp')
  const result=await externalToolManagement(ctx,{action:'acquire',id:'blender'},String(id)) as any
  expect(result).toMatchObject({status:'existing-software',installationComplete:true,mcpComplete:false,software:{id:'blender',installed:true,version:'Blender test-version',location:binary}})
  expect(spawned).toBe(0);expect(ctx.jobs.list(id)).toHaveLength(0)
  const jobId=await startExternalAcquisition(ctx,{id:'blender',sessionId:String(id)})
  await ctx.jobs.wait((await import('@deepseek-ai/dsh-jobs')).JobId(jobId),3000,id)
  const receipt=await externalToolManagement(ctx,{action:'status',jobId},String(id)) as any
  expect(receipt.job).toMatchObject({status:'completed',label:'Blender existing software check'});expect(receipt.installationComplete).toBe(false)
  expect(JSON.parse(receipt.output.map((v:any)=>v.text).join(''))).toMatchObject({action:'reuse-existing-software',installationComplete:true,location:binary,version:'Blender test-version'});expect(spawned).toBe(0)
  await expect(externalToolManagement(ctx,{action:'acquire',id:'invented'},String(id))).rejects.toThrow('EXTERNAL_ACQUISITION_UNSUPPORTED')
  await expect(externalToolManagement(ctx,{action:'acquire',id:'unity-mcp'},String(id))).rejects.toThrow('EXTERNAL_POLICY_UNAVAILABLE')
  await expect(externalToolManagement(ctx,{action:'inspect'},'missing-session')).rejects.toThrow('SESSION_NOT_LIVE')
 }finally{if(old===undefined)delete process.env.BLENDER_EXECUTABLE;else process.env.BLENDER_EXECUTABLE=old}
})

test('默认known MCP保用户namespace和停用条目，不重新配置或启用',async()=>{
 const {associateInstalledKnownMcp}=await import('../src/external-tools-host.ts')
 const rows=[{disabled:true,options:{name:'@deepseek-ai/dsh-mcp-client',config:{serverName:'my-unity',command:'/user/bin/mcp-for-unity'}}},{disabled:true,options:{name:'@deepseek-ai/dsh-mcp-client',config:{serverName:'my-desktop',command:'/user/bin/computer-use-linux'}}},{disabled:true,options:{name:'@deepseek-ai/dsh-mcp-client',config:{serverName:'my-blender',command:'/user/bin/mcp-for-blender'}}}]
 const ctx={get:(name:string)=>name==='settings'?{writable:true}:name==='configEditor'?{entries:()=>rows}:undefined} as unknown as Context
 await associateInstalledKnownMcp(ctx,[{kind:'unity',command:'/new/mcp-for-unity',args:['--transport','stdio'],env:{UNITY_MCP_STATUS_DIR:'/user/.unity-mcp'}},{kind:'computer-use-linux',command:'/new/computer-use-linux',args:['mcp'],env:{HOME:'/real-user'}},{kind:'blender',command:'/new/mcp-for-blender',args:[],env:{},port:9876}])
 expect(rows.map(row=>row.options.config.serverName)).toEqual(['my-unity','my-desktop','my-blender']);expect(rows.every(row=>row.disabled)).toBe(true)
})

test('已装计算机MCP通过真实原生profile事务追加桌面env，重复关联幂等',async()=>{
 const {associateInstalledKnownMcp}=await import('../src/external-tools-host.ts')
 const h=await preferencesFixture()
 h.ctx.provide('systemPrompt',{tools:()=>()=>{},section:()=>()=>{},getSectionOrder:()=>0} as never)
 await h.ctx.plugin(ToolRuntime); await h.ctx.plugin(NativeToolRegistry)
 const defaults=[{kind:'computer-use-linux' as const,command:'/missing-test-only/computer-use-linux',args:['mcp'],env:{HOME:'/real-desktop-user',DISPLAY:':7',XDG_STATE_HOME:'/real-desktop-user/.local/state'}}]
 await associateInstalledKnownMcp(h.ctx,defaults)
 const before=await readFile(h.profile.patchPath,'utf8')
 expect(before).not.toContain('mcp__')
 expect(before).toContain('computer-use-linux')
 expect(before).toContain('/real-desktop-user')
 expect(before).toContain('DISPLAY')
 await associateInstalledKnownMcp(h.ctx,defaults)
 expect(await readFile(h.profile.patchPath,'utf8')).toBe(before)
})
