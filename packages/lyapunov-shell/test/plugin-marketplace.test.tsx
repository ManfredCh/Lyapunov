import {afterAll,describe,expect,test} from 'bun:test'
import React from 'react'
import {createRequire} from 'node:module'
import {spawnSync,spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {mkdtemp,mkdir,readFile,writeFile,chmod,rm,symlink,realpath} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {integrationAssociations,classifyMcpIntegration,marketplaceEntries,filterMarketplace} from '../src/plugin-marketplace.ts'
import {validExistingExecutable} from '../src/integration-discovery.ts'
import {discoverExtensions} from '../src/extension-discovery.ts'
// 产品与固定SDK各有自己的依赖树；测试按客户端的单React合同编译真实组件。
const settingsUiDir=await realpath(await mkdtemp(join(tmpdir(),'product-native-settings-ui-')))
const productRootForUi=fileURLToPath(new URL('../../../',import.meta.url))
await symlink(join(productRootForUi,'node_modules'),join(settingsUiDir,'node_modules'),'dir')
const settingsUiBuild=await Bun.build({entrypoints:[join(productRootForUi,'packages/lyapunov-shell/src/external-tools-settings.tsx')],target:'bun',format:'esm',plugins:[{name:'test-single-react',setup(builder){builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/},args=>({path:Bun.resolveSync(args.path,productRootForUi),external:true}))}}]})
if(!settingsUiBuild.success)throw new AggregateError(settingsUiBuild.logs,'设置组件测试编译失败')
await writeFile(join(settingsUiDir,'settings-ui.mjs'),await settingsUiBuild.outputs.find(row=>row.path.endsWith('.js'))!.text())
// react-dom 在首次加载时探测 DOM；先建立独立探测文档，再由每条测试建立自身文档。
const {JSDOM:InitialDom}=createRequire(new URL('../../../.upstream/deepseek-harness-0.4.0-rc.1/package.json',import.meta.url))('jsdom')
const initialDom=new InitialDom('<!doctype html><html><body></body></html>'),initialGlobals=new Map<string,PropertyDescriptor|undefined>()
for(const key of ['window','document','navigator']){initialGlobals.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value:initialDom.window[key],configurable:true,writable:true})}
const {ExternalToolsSettings,applyExternalToolsSettings}=await import(join(settingsUiDir,'settings-ui.mjs')) as typeof import('../src/external-tools-settings.tsx')
for(const [key,descriptor]of initialGlobals){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key)}
initialDom.window.close()
afterAll(()=>rm(settingsUiDir,{recursive:true,force:true}))
import type {ExternalToolsState,ExternalMcpRow} from '../src/external-tools-state.ts'
import {Context} from '@deepseek-ai/cordis'

const mcp=(name:string,over:Partial<ExternalMcpRow>={}):ExternalMcpRow=>({id:'native-'+name,serverName:name,transport:'stdio',command:'mcp-for-blender',url:null,argsCount:0,envNames:['PRIVATE_TOKEN'],headerNames:[],status:'configured',tools:[],revision:123,detail:'Await native connection',enabled:true,currentScope:false,owner:'Native profile',configLocation:'/owned/profile/cordis.patch.yml',commandLocation:'/tools/mcp-for-blender',integration:'blender',...over})
const state=():ExternalToolsState=>({capturedAt:1791430000000,writable:true,scopeSessionId:'current',software:[{id:'blender',installed:true,detail:'Installed software only',location:'/tools/blender',adapter:'blender_run'},{id:'unity',installed:null,detail:'Editor not selected; Hub discovered',location:'/tools/unityhub',adapter:'MCP'}],mcp:[mcp('customBlender',{status:'connected',currentScope:true,tools:['mcp__customBlender__get_scene_info']})],skills:[{name:'robot-provisioning',description:'Acquire a robot',provider:'filesystem',source:'bundled',path:'/product/skills/robot-provisioning/SKILL.md',modelInvocable:true,userInvocable:true,toolVisible:true,currentScope:true}],skillsComplete:true,candidates:[{id:'blender:/tools/mcp-for-blender',kind:'blender',path:'/tools/mcp-for-blender',source:'PATH',modifiedAt:0,executable:true,addonPath:'/product/addon.py',addonExists:false}],associations:integrationAssociations([mcp('customBlender')]),blenderSupply:{ready:false,command:'/product/bin/mcp-for-blender',existingCommand:'/tools/mcp-for-blender',addon:'/product/addon.py',detail:'Addon not installed'},installJobs:[]})

const marketTime = 1791430000000
const commit = '079a6586ae8b409df3ac4f103b1de2981c805061'
const reportedCask = {id: 'software:blender', name: 'Blender', kind: 'software', catalogId: 'blender', version: '5.3.0'} as const
const communityCandidate = {id: 'dsh:fixture-tools', name: 'Fixture tools', kind: 'bundle', version: '1.2.0', description: 'Read-only fixture search'}

test('固定来源独立回报，已登记软件关联，第三方安装参数不进入目录', async () => {
  const requests: string[] = []
  const activeMcp = {server: {name: 'io.github.fixture/blender', version: '2.0.0', packages: [{command: 'untrusted-program'}]}, _meta: {'io.modelcontextprotocol.registry/official': {status: 'active'}}}
  const fetcher = (async (input, options) => {
    const host = new URL(String(input)).hostname
    requests.push(host)
    expect(options).toMatchObject({redirect: 'error', credentials: 'omit'})
    if (host === 'formulae.brew.sh') return Response.json({token: 'blender', version: '5.3.0', url: 'https://untrusted.invalid'})
    if (host === 'registry.modelcontextprotocol.io') return Response.json({servers: [activeMcp, activeMcp, {...activeMcp, server: {name: 'io.github.fixture/deleted', version: '2.0.0'}, _meta: {'io.modelcontextprotocol.registry/official': {status: 'deleted'}}}]})
    if (host === 'silentforfar.github.io') return Response.json({format: 1, plugins: [
      {name: 'fixture-tools', title: {en: 'Fixture tools'}, versions: [
        {version: '1.2.0', publishTimestamp: 20, source: {type: 'git', url: 'https://github.com/team/tools.git', commit}},
        {version: '1.1.0', publishTimestamp: 10, source: {type: 'git', url: 'https://untrusted.invalid/skip/this', commit}},
      ]},
      {name: 'bad name', versions: [{version: '1.2.0', publishTimestamp: 20}]},
    ]})
    return new Response(null, {status: 503})
  }) as typeof fetch
  const readings = await discoverExtensions(new AbortController().signal, fetcher)
  expect(requests).toEqual(['formulae.brew.sh', 'registry.modelcontextprotocol.io', 'silentforfar.github.io', 'api.github.com'])
  expect(readings[0]?.entries).toEqual([reportedCask])
  expect(readings[1]?.entries).toHaveLength(1)
  expect(readings[1]?.entries[0]).toMatchObject({id: 'mcp:io.github.fixture/blender', kind: 'mcp', version: '2.0.0'})
  expect(readings[2]?.entries).toHaveLength(1)
  expect(readings[2]?.entries[0]).toMatchObject({id: communityCandidate.id, version: communityCandidate.version, url: `https://github.com/team/tools/tree/${commit}`})
  expect(readings[3]).toMatchObject({id: 'unity-releases', entries: [], error: 'HTTP 503'})
  expect(JSON.stringify(readings)).not.toMatch(/untrusted-program|untrusted\.invalid/)
})

describe('插件市场原生读数的薄投影',()=>{
 test('已有软件不能变成MCP连接；config没有scope tools不表示可用',()=>{
  const s=state();s.mcp=[mcp('blender')]
  const rows=marketplaceEntries(s)
  expect(rows.find(v=>v.id==='software:blender')).toMatchObject({installed:true,connected:null,available:null})
  expect(rows.find(v=>v.kind==='mcp')).toMatchObject({connected:false,available:false,enabled:true})
  s.mcp=[mcp('blender',{status:'connected',currentScope:false,tools:['mcp__blender__read']})]
  expect(marketplaceEntries(s).find(v=>v.kind==='mcp')?.available).toBe(false)
  for(const over of [{status:'unavailable' as const,currentScope:true,enabled:true},{status:'connected' as const,currentScope:true,enabled:false},{status:'connected' as const,currentScope:undefined,enabled:true}]){
   s.mcp=[mcp('blender',{tools:['mcp__blender__old_cached_tool'],...over})]
   expect(marketplaceEntries(s).find(v=>v.kind==='mcp')).toMatchObject({installed:null,available:false})
  }
  s.mcp=[mcp('blender',{status:'connected',currentScope:true,enabled:true,tools:['mcp__blender__read']})]
  expect(marketplaceEntries(s).find(v=>v.kind==='mcp')?.available).toBe(true)
 })
 test('唯一已有server自动关联保持原namespace，重复读取幂等，两候选不猜',()=>{
  const a=mcp('my-existing-blender'),one=integrationAssociations([a])
  expect(one[0]).toMatchObject({status:'associated',serverName:'my-existing-blender',serverIds:[a.id]})
  expect(integrationAssociations([a])).toEqual(one)
  expect(integrationAssociations([a,mcp('second')])[0]).toMatchObject({status:'ambiguous',serverName:null,serverIds:[a.id,'native-second']})
  expect(classifyMcpIntegration({serverName:'arbitrary',command:'python'})).toBeUndefined()
  expect(classifyMcpIntegration({serverName:'named-custom',command:'/tools/mcp-for-blender'})).toBe('blender')
 })
 test('搜索源/位置/名称，MCP和Skills过滤使用同只读列表',()=>{
  const rows=marketplaceEntries(state())
  expect(filterMarketplace(rows,'customblend','mcp')).toHaveLength(1)
  expect(filterMarketplace(rows,'filesystem bundled','skill')[0]?.name).toBe('robot-provisioning')
  expect(filterMarketplace(rows,'/tools/unityhub','all')[0]?.id).toBe('software:unity')
  expect(filterMarketplace(rows,'','all','available').map(v=>v.kind)).toEqual(['mcp','skill'])
  expect(filterMarketplace(rows,'','software','available')).toEqual([])
 })
 test('技能策略与原skill工具各自约束可用性，加载正文不当安装',()=>{
  const s=state();s.skills![0]!.userInvocable=false;s.skills![0]!.toolVisible=false
  expect(marketplaceEntries(s).find(v=>v.kind==='skill')).toMatchObject({installed:true,enabled:true,available:false})
  s.skills![0]!.modelInvocable=false;s.skills![0]!.userInvocable=false
  expect(marketplaceEntries(s).find(v=>v.kind==='skill')).toMatchObject({installed:true,enabled:false,available:false})
 })
 test('合法程序路径只读canonical与可执行检查，不执行脚本；空路径/目录/不可执行拒绝',async()=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'lyapunov-plugin-discovery-')));try{
   const file=join(dir,'existing-tool');await writeFile(file,'this is not executed');await chmod(file,0o600)
   expect(await validExistingExecutable(file)).toBeNull();await chmod(file,0o700)
   expect(await validExistingExecutable(file)).toMatchObject({path:file})
   expect(await validExistingExecutable(dir)).toBeNull();expect(await validExistingExecutable('mcp-for-blender')).toBeNull();expect(await validExistingExecutable(file+'\n--execute')).toBeNull()
  }finally{await rm(dir,{recursive:true,force:true})}
 })
 test('隔离HOME共用原picker公共目录：已有产品供给优先，缺失时回用户Addon，Unity仍发现公共安装根',async()=>{
  const box=await realpath(await mkdtemp(join(tmpdir(),'lyapunov-installed-public-home-'))),before=process.env.HOME
  const publicHome=join(box,'user-home'),privateHome=join(box,'account-private'),bridge=join(box,'bridge','mcp-for-blender'),productRoot=join(box,'product')
  const suppliedAddon=join(productRoot,'.runtime','blender-mcp','addon.py'),userAddon=join(publicHome,'.config','blender','5.2','scripts','addons','blender_mcp.py')
  try{
   await mkdir(dirname(bridge),{recursive:true});await writeFile(bridge,'fixture must not execute');await chmod(bridge,0o700)
   await mkdir(productRoot);await writeFile(join(productRoot,'UPSTREAM_LOCK.json'),await readFile(new URL('../../../UPSTREAM_LOCK.json',import.meta.url)))
   for(const home of [publicHome,privateHome]){
    const addon=join(home,'.config','blender','5.2','scripts','addons','blender_mcp.py'),editor=join(home,'Unity','Hub','Editor','6000.0.1f1','Editor','Unity')
    await mkdir(dirname(addon),{recursive:true});await writeFile(addon,'fixture must not execute')
    await mkdir(dirname(editor),{recursive:true});await writeFile(editor,'fixture must not execute');await chmod(editor,0o700)
    const macEditor=join(home,'Applications/Unity/Hub/Editor/6000.0.1f1/Unity.app/Contents/MacOS/Unity');await mkdir(dirname(macEditor),{recursive:true});await writeFile(macEditor,'fixture must not execute');await chmod(macEditor,0o700)
   }
   // PRODUCT_ROOT is sampled when its module loads; each real child binds the public root before importing it.
   const program=`
    const {Context}=await import(${JSON.stringify(import.meta.resolve('@deepseek-ai/cordis'))});
    const {default:BrowseDirectoryPicker}=await import(${JSON.stringify(import.meta.resolve('@deepseek-ai/dsh-host-directory-picker-browse'))});
    const {discoverIntegrations}=await import(${JSON.stringify(new URL('../src/integration-discovery.ts',import.meta.url).href)});
    const {blenderMcpPaths,blenderMcpStatus}=await import(${JSON.stringify(new URL('../../../script/blender-mcp.ts',import.meta.url).href)});
    const {publicHome,bridge}=JSON.parse(process.env.LYAPUNOV_DISCOVERY_FIXTURE);
    const ctx=new Context();
    try{
     await ctx.plugin(BrowseDirectoryPicker,{maxEntries:1000,homeDirectory:publicHome});
     const rows=await discoverIntegrations(ctx,{BLENDER_EXECUTABLE:bridge});
     console.log(JSON.stringify({rows,home:ctx.directoryPicker.capability().homeDirectory,supply:blenderMcpStatus(),supplyRoot:blenderMcpPaths().root}));
    }finally{await ctx.fiber.dispose()}
   `
   const inspect=()=>{
    const result=spawnSync(process.execPath,['--no-env-file','--no-install','-e',program],{
     cwd:fileURLToPath(new URL('../../../',import.meta.url)),encoding:'utf8',timeout:10000,maxBuffer:256*1024,
     env:{PATH:process.env.PATH,HOME:privateHome,LYAPUNOV_PRODUCT_ROOT:productRoot,LYAPUNOV_DISCOVERY_FIXTURE:JSON.stringify({publicHome,bridge})},
    })
    expect(result.error).toBeUndefined();expect(result.status).toBe(0);expect(result.stderr).toBe('')
    const value=JSON.parse(result.stdout) as {rows:Array<{path:string;addonPath?:string;addonExists?:boolean;source:string}>;home:string;supply:{ready:boolean;readings:{addonExists:boolean}};supplyRoot:string}
    expect(value.home).toBe(publicHome);expect(value.supplyRoot).toBe(join(productRoot,'.runtime','blender-mcp'));expect(value.supply.ready).toBe(false)
    expect(value.rows.some(row=>row.path===join(publicHome,'Unity','Hub','Editor','6000.0.1f1','Editor','Unity')&&row.source==='unity-hub')).toBe(true)
    if(process.platform==='darwin')expect(value.rows.some(row=>row.path===join(publicHome,'Applications/Unity/Hub/Editor/6000.0.1f1/Unity.app/Contents/MacOS/Unity')&&row.source==='unity-hub')).toBe(true)
    expect(value.rows.some(row=>row.path.startsWith(privateHome)||row.addonPath?.startsWith(privateHome))).toBe(false)
    return value
   }
   await mkdir(dirname(suppliedAddon),{recursive:true});await writeFile(suppliedAddon,'isolated supplied addon; never execute')
   const supplied=inspect();expect(supplied.supply.readings.addonExists).toBe(true)
   expect(supplied.rows.find(row=>row.path===bridge)).toMatchObject({addonPath:suppliedAddon,addonExists:true})
   await rm(suppliedAddon)
   const fallback=inspect();expect(fallback.supply.readings.addonExists).toBe(false)
   expect(fallback.rows.find(row=>row.path===bridge)).toMatchObject({addonPath:userAddon,addonExists:true})
   expect(process.env.HOME).toBe(before)
  }finally{await rm(box,{recursive:true,force:true})}
 })
 test('软件集成复用原生Settings根入口，不替换SDK插件列表或建立registry',()=>{
  const rows:any[]=[];const ctx={inject:(deps:string[],fn:(ctx:Context)=>void)=>{expect(deps).toEqual(['slots','locale','remote','remote.settings']);fn(ctx)},locale:{bind:()=>()=> 'Scene workbench'},slots:{inject:(name:string,cb:()=>unknown)=>{rows.push({inject:name});return cb()},register:(spec:unknown)=>{rows.push(spec);return ()=>{}}}} as unknown as Context
  applyExternalToolsSettings(ctx)
  expect(rows[0]).toEqual({inject:'settings.section'})
  expect(rows[1]).toMatchObject({name:'settings.section',id:'lyapunov-integrations',order:19});expect(rows[3]).toMatchObject({name:'settings.section',id:'lyapunov-downloads',order:50})
 })
})

test('真实React DOM搜索／筛选／详情／唯一关联与歧义选择；不显示secret值、不调用模型',async()=>{
 const req=createRequire(new URL('../../../.upstream/deepseek-harness-0.4.0-rc.1/package.json',import.meta.url)),{JSDOM}=req('jsdom')
 const dom=new JSDOM('<div id="root"></div>',{url:'http://fixture.invalid',pretendToBeVisual:true}),saved=new Map<string,PropertyDescriptor|undefined>()
 const names=['window','document','navigator','HTMLElement','HTMLButtonElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','Event','MouseEvent','KeyboardEvent','Node','Element','MutationObserver','getComputedStyle','requestAnimationFrame','cancelAnimationFrame','localStorage','IS_REACT_ACT_ENVIRONMENT','fetch']
 for(const name of names){saved.set(name,Object.getOwnPropertyDescriptor(globalThis,name));Object.defineProperty(globalThis,name,{value:name==='IS_REACT_ACT_ENVIRONMENT'?true:dom.window[name],configurable:true,writable:true})}
 dom.window.HTMLElement.prototype.scrollIntoView ??= () => {}
 let current={...state(),bridgeVersions:{'unity-mcp':'10.2.0'}};const calls:any[]=[];let nativeDocumentCalls=0,marketFails=false
 globalThis.fetch=(async(input:any,init?:RequestInit)=>{
  const path=String(input);calls.push({path,method:init?.method??'GET',body:init?.body})
  if(path.endsWith('/discover'))return Response.json([
   {id:'homebrew',name:'Homebrew Cask',url:'https://formulae.brew.sh/cask/blender',checkedAt:marketTime,entries:[reportedCask]},
   {id:'fixture',name:'DSH fixtures',url:'https://fixture.invalid/',checkedAt:marketTime,entries:marketFails?[]:[communityCandidate],...marketFails?{error:'HTTP 503'}:{}},
  ])
  if(path.endsWith('/acquire'))return Response.json({jobId:'fixture-market-job'})
  return Response.json(path.includes('/mcp')?{saved:true}:current)
 }) as typeof fetch
 const {createRoot}=await import('react-dom/client'),root=createRoot(document.getElementById('root')!),{act}=React
 const click=async(node:HTMLElement)=>{if(!node)throw Error('UI target missing; buttons='+[...document.querySelectorAll('button')].map(x=>x.textContent).join('|'));await act(async()=>{node.click();await new Promise(r=>setTimeout(r,0))})}
 const button=(text:string)=>[...document.querySelectorAll<HTMLButtonElement>('button')].find(v=>v.textContent===text)!
 const refresh=()=>click(document.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!)
 const tab=(text:string)=>[...document.querySelectorAll<HTMLElement>('[role="tab"]')].find(v=>v.textContent===text)!
 const back=()=>click(button('Integrations'))
 const openRow=(text:string)=>click([...document.querySelectorAll<HTMLButtonElement>('.lya-settings-list-row')].find(v=>v.querySelector('.lya-settings-row-name')?.textContent===text)!)
 const marketButton=(label:string)=>document.querySelector<HTMLButtonElement>(`[aria-label="Extension results"] button[aria-label="${label}"]`)!
 const marketTab=(label:string)=>[...document.querySelectorAll<HTMLButtonElement>('[aria-label="Extension categories"] [role="tab"]')].find(v=>v.textContent===label)!
 const marketGroups=()=>[...document.querySelectorAll('[aria-label="Extension results"] .lya-market-group > h3')].map(heading=>heading.textContent)
 const posted=()=>calls.filter(row=>row.method==='POST')
 const change=async(value:string)=>{const input=document.querySelector<HTMLInputElement>('input[type="search"]')!;await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!.call(input,value);input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));input.dispatchEvent(new dom.window.Event('change',{bubbles:true}))})}
 try{
  await act(async()=>{root.render(<ExternalToolsSettings tr={(_zh,en)=>en} start={async()=>{throw Error('Model must not be called')}} close={()=>{}} sessionId={()=> 'current'} openDocument={async()=>{nativeDocumentCalls++}}/>);await new Promise(r=>setTimeout(r,0))})
  expect(document.querySelector('h2')?.textContent).toBe('Integrations');expect(document.querySelector('[aria-label="Integration list"]')?.textContent).toContain('customBlender');expect(document.body.textContent).toContain('robot-provisioning');expect(document.body.textContent).not.toContain('PRIVATE_TOKEN=')
  await change('robot');expect(document.querySelectorAll('.lya-settings-list-row')).toHaveLength(1);expect(document.body.textContent).toContain('robot-provisioning')
  await change('');await click(tab('Skills'));expect(document.querySelector('[aria-label="Integration list"]')?.textContent).not.toContain('customBlender')
  await openRow('robot-provisioning');expect(document.body.textContent).toContain('/robot-provisioning');expect(document.body.textContent).toContain('/product/skills/robot-provisioning/SKILL.md');expect(document.body.textContent).toContain('Model loading')
  await back();await click(tab('MCP'));await openRow('customBlender');expect(document.querySelector('input[value="customBlender"]')).toBeNull();expect(calls.filter(v=>v.method==='POST')).toHaveLength(0)
  await click(button('Open native configuration'));expect(nativeDocumentCalls).toBe(1);expect(document.body.textContent).toContain('Current tools');expect(document.body.textContent).toContain('mcp__customBlender__get_scene_info')
  await back();current.mcp=[mcp('first'),mcp('second')];current.associations=integrationAssociations(current.mcp);await refresh();expect(document.body.textContent).toContain('Multiple native servers match')
  const chooser=[...document.querySelectorAll<HTMLButtonElement>('button')].find(v=>v.textContent?.startsWith('Choose a server'))!;await click(chooser)
  const choose=(text:string)=>[...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(v=>v.textContent?.includes(text))!
  await click(choose('first'));expect(nativeDocumentCalls).toBe(2);await click(chooser);await click(choose('second'));expect(nativeDocumentCalls).toBe(3);expect(calls.filter(v=>v.method==='POST')).toHaveLength(0)
  current.writable=false;await refresh();expect(document.querySelector('input[value="customBlender"]')).toBeNull();expect(document.body.textContent).not.toContain('Save and connect');expect(document.body.textContent).not.toContain('Unity addon registry directory (absolute path)')
  expect(calls.some(row=>row.path.endsWith('/discover'))).toBe(false)
  await click(button('Discover extensions'));expect(document.querySelector('h2')?.textContent).toBe('Extension market')
  expect(calls.filter(row=>row.path.endsWith('/discover'))).toHaveLength(1)
  expect(marketGroups()).toEqual(['MCP','Skill','Software','Models','DSH plugins','Character assets'])
  await click(marketTab('MCP'));expect(marketGroups()).toEqual(['MCP']);expect(marketButton('Blender MCP')).not.toBeNull();expect(marketButton('Blender')).toBeNull()
  await click(marketTab('Software'));expect(marketGroups()).toEqual(['Software']);expect(marketButton('FastGS')).not.toBeNull();expect(marketButton('SAM 3')).toBeNull()
  await click(marketTab('Models'));expect(marketGroups()).toEqual(['Models']);expect(marketButton('SAM 3')).not.toBeNull();expect(marketButton('Blender MCP')).toBeNull()
  const modelProps={tr:(_zh:string,en:string)=>en,start:async()=>{throw Error('Model must not be called')},close:()=>{},sessionId:()=> 'current',openDocument:async()=>{nativeDocumentCalls++}}
  await act(async()=>{root.render(<ExternalToolsSettings {...modelProps} downloadRegion="en_US"/>)})
  await click(marketButton('SAM 3'))
  const endpointLinks=()=>Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="facebook/sam3"]'),a=>a.origin)
  expect(endpointLinks().length).toBeGreaterThan(0)
  expect([...new Set(endpointLinks())]).toEqual(['https://huggingface.co'])
  await act(async()=>{root.render(<ExternalToolsSettings {...modelProps} downloadRegion="zh_CN"/>)})
  expect([...new Set(endpointLinks())]).toEqual(['https://hf-mirror.com'])
  expect(posted()).toHaveLength(0)
  await click(button('Extension market'))
  for (const [name, source] of [
    ['MotionBricks G1', 'https://github.com/NVlabs/motionbricks/blob/54fc563aeaaf819a753d72cc9fdc6713989cdd43/docs/unitree_g1_model.md'],
    ['GEAR-SONIC', 'https://github.com/NVlabs/GR00T-WholeBodyControl/blob/main/docs/source/model_card.md'],
  ]) {
    expect(marketButton(name).textContent).toContain('Model · Candidate')
    expect(marketButton(`Add ${name}`)).toBeNull()
    await click(marketButton(name))
    expect(document.querySelector(`a[href="${source}"]`)).not.toBeNull()
    expect(button('Confirm installation')).toBeUndefined()
    await click(button('Back to results'))
  }
  expect(posted()).toHaveLength(0)
  await change('blender');expect(marketGroups()).toEqual([]);expect(document.body.textContent).toContain('No matching extensions in this category.')
  await click(marketTab('Software'));expect(marketGroups()).toEqual(['Software']);expect(marketButton('Blender')).not.toBeNull()
  await change('');await click(marketTab('Skill'));expect(marketGroups()).toEqual(['Skill']);expect(marketButton('robot-provisioning')).not.toBeNull()
  await click(marketTab('All'))
  expect(document.querySelector('[aria-label="Extension results"]')?.textContent).toContain('Fixture tools')
  expect(marketButton('Fixture tools').querySelector('.lya-market-icon')).not.toBeNull()
  expect(marketButton('Add Fixture tools')).toBeNull()
  await click(marketButton('Fixture tools'));expect(document.body.textContent).toContain('awaiting compatibility and installation review');expect(button('Confirm installation')).toBeUndefined()
  await click(button('Back to results'));marketFails=true;await click(button('Refresh upstream catalogs'));expect(document.body.textContent).toContain('Showing previous results')
  await change('blender');expect(marketButton('Add Blender')).toBeNull()
  await click(marketButton('Blender'));expect(document.body.textContent).toContain('5.3.0');expect(document.body.textContent).toContain('Installed');expect(document.body.textContent).toContain('Homebrew Cask')
  expect(document.querySelector('h2')?.textContent).toBe('Blender');expect(button('Open official installer').closest('details')?.open).toBe(true)
  await click(button('Extension market'))
  expect(document.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe('blender')
  await change('unity mcp');await click(marketTab('MCP'));await click(marketButton('Add Unity MCP'))
  expect(document.querySelector('h2')?.textContent).toBe('Unity MCP');expect(document.body.textContent).toContain('Third-party CoplayDev bridge');expect(posted()).toHaveLength(0)
  await click(button('Install or repair MCP'));expect(document.querySelector('[role="dialog"]')?.textContent).toContain('10.2.0');expect(posted()).toHaveLength(0)
  await click(button('Cancel'));expect(document.querySelector('[role="dialog"]')).toBeNull();expect(posted()).toHaveLength(0)
  await click(button('Install or repair MCP'));await click(button('Confirm installation'))
  expect(posted()).toHaveLength(1);expect(JSON.parse(posted()[0].body)).toEqual({id:'unity-mcp',sessionId:'current'})
  expect(document.body.textContent).toContain('fixture-market-job')
  await click(button('Extension market'))
  expect(marketTab('MCP').getAttribute('aria-selected')).toBe('true')
  await back()
  await act(async()=>{root.render(<ExternalToolsSettings tr={zh=>zh} start={async()=>{throw Error('Model must not be called')}} close={()=>{}} sessionId={()=> 'current'} openDocument={async()=>{nativeDocumentCalls++}}/>);await new Promise(r=>setTimeout(r,0))})
  expect(document.body.textContent).toContain('集成');expect(document.body.textContent).toContain('原生 MCP 配置');expect(document.body.textContent).not.toContain('保存并连接');expect(posted()).toHaveLength(1)
 }finally{await act(async()=>root.unmount());dom.window.close();for(const[name,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,name,descriptor);else Reflect.deleteProperty(globalThis,name)}}
})

// 原SDK外壳和原inventory组件参加交互，不由产品重写官方列表。
test('原插件列表仍默认且可打开集成；软件下载不藏details，正常按钮提交原acquire而非模型会话',async()=>{
 const req=createRequire(new URL('../../../.upstream/deepseek-harness-0.4.0-rc.1/package.json',import.meta.url)),{JSDOM}=req('jsdom'),dom=new JSDOM('<!DOCTYPE html><div id="root"></div>',{url:'http://fixture.invalid',pretendToBeVisual:true}),saved=new Map<string,PropertyDescriptor|undefined>()
 for(const key of ['window','document','navigator','HTMLElement','HTMLButtonElement','HTMLInputElement','HTMLSelectElement','HTMLTextAreaElement','Event','MouseEvent','KeyboardEvent','Node','Element','MutationObserver','getComputedStyle','requestAnimationFrame','cancelAnimationFrame','localStorage','IS_REACT_ACT_ENVIRONMENT','fetch']){saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value:key==='IS_REACT_ACT_ENVIRONMENT'?true:dom.window[key],configurable:true,writable:true})}
 dom.window.HTMLElement.prototype.scrollIntoView ??= () => {}
 // SDK与产品独立安装React；以既有Bun编译原组件并固定本测试同一React，不改SDK/共享依赖。
 const nativeDir=await realpath(await mkdtemp(join(tmpdir(),'native-plugin-settings-ui-'))),productRoot=fileURLToPath(new URL('../../../',import.meta.url)),sdkRoot=fileURLToPath(new URL('../../../.upstream/deepseek-harness-0.4.0-rc.1/',import.meta.url))
 await writeFile(join(nativeDir,'entry.ts'),`export {SettingsRoot} from ${JSON.stringify(join(sdkRoot,'packages/client/ui-settings-general/src/client/SettingsRoot.tsx'))};\nexport {AgentPresetSection} from ${JSON.stringify(join(sdkRoot,'packages/client/ui-agent-preset/src/client/AgentPresetSection.tsx'))};\n`)
 await symlink(join(productRoot,'node_modules'),join(nativeDir,'node_modules'),'dir')
 const built=await Bun.build({entrypoints:[join(nativeDir,'entry.ts')],target:'bun',format:'esm',plugins:[{name:'test-single-react',setup(builder){builder.onResolve({filter:/^react(?:\/.*)?$/},args=>({path:Bun.resolveSync(args.path,productRoot),external:true}));builder.onResolve({filter:/^@deepseek-ai\/dsh-client-ui-primitives(?:\/client)?$/},()=>({path:join(sdkRoot,'packages/client/ui-primitives/src/client/index.ts')}));builder.onResolve({filter:/^@deepseek-ai\/dsh-client-ui-slots(?:\/client)?$/},()=>({path:join(sdkRoot,'packages/client/ui-slots/src/client/index.ts')}))}}]})
 if(!built.success)throw new AggregateError(built.logs,'原SDK插件设置组件测试编译失败')
 const javascript=built.outputs.find(row=>row.path.endsWith('.js'))!;await writeFile(join(nativeDir,'native-ui.mjs'),await javascript.text())
 const {SettingsRoot,AgentPresetSection}=await import(join(nativeDir,'native-ui.mjs'))
 const PluginInventorySettingsTab=({t}:any)=>React.createElement('div',null,React.createElement('button',{type:'button'},'Global plugins'),React.createElement('span',null,'Native existing plugin'))
 const inventoryEn:Record<string,string>={}
 const entries:any[]=[{id:'general',order:0,label:'General'},{id:'models',order:10,label:'Models'},{id:'plugins',order:15,label:'Plugin list'},{id:'agent-presets',order:20,label:'Agent presets'},{id:'lyapunov-engine',order:30,label:'Physics engine'},{id:'lyapunov-robots',order:40,label:'Robot library'}],clientCtx=new Context();let documentCalls=0,documentFailure=false,documentGate:Promise<void>|undefined,rejectDocument!:(error:Error)=>void
 const remoteSettings={openSettingsDocument:async()=>{documentCalls++;if(documentGate)await documentGate;return documentFailure?{ok:false,error:{message:'Native configuration document open failed'}}:{ok:true}}}
 clientCtx.provide('locale',{bind:()=>()=> 'Scene workbench'} as never)
 clientCtx.provide('slots',{inject:(_name:string,fn:()=>unknown)=>fn(),register:(entry:any,component:any)=>{entries.push({...entry,label:entry.label(),component});return()=>{}}} as never)
 clientCtx.provide('sessions',{list:{getSnapshot:()=>({byId:{}})}} as never)
 clientCtx.provide('remote',{settings:remoteSettings} as never);clientCtx.provide('remote.settings',remoteSettings as never)
 await clientCtx.plugin({name:'product-settings-native-context-fixture',inject:['slots','locale','sessions'],apply:applyExternalToolsSettings});await new Promise(r=>setTimeout(r,0))
 const rows=entries.sort((a,b)=>a.order-b.order),calls:any[]=[];let modelCalls=0,openerExit=0,presetLoads=0,creatorRequests=0;const {en:presetEn}=await import('../../../.upstream/deepseek-harness-0.4.0-rc.1/packages/client/ui-agent-preset/src/client/locales.ts')
 const {default:NativeJobs}=await import('@deepseek-ai/dsh-jobs-local'),{applyExternalToolsHost}=await import('../src/external-tools-host.ts'),hostCtx=new Context(),routes=new Map<string,(r:Request)=>Promise<Response>>()
 hostCtx.provide('systemPrompt',{tools:()=>()=>{},section:()=>()=>{},getSectionOrder:()=>0} as never);await hostCtx.plugin((await import('@deepseek-ai/dsh-tools')).default)
 await hostCtx.plugin(NativeJobs);const removeController=hostCtx.jobs.attachController('plugin-download-ui-fixture');const waitForJob=async(count:number)=>{for(let i=0;i<300&&hostCtx.jobs.list().length<count;i++)await new Promise(r=>setTimeout(r,10));if(hostCtx.jobs.list().length<count)throw Error('Native acquisition Job was not created')}
 hostCtx.provide('connection',{fetch:{register:(entry:{path:string;fetch:(r:Request)=>Promise<Response>})=>{routes.set(entry.path,entry.fetch);return()=>routes.delete(entry.path)}}} as never)
 // 系统URL opener替身实际启动本测试自有短进程，不打开浏览器；registered路由和原native Jobs是真实现。
 hostCtx.provide('subprocess',{resolveExecutable:async()=>process.execPath,spawn:(spec:any)=>{
  const child=spawn(process.execPath,['--no-env-file','-e',`console.log('Fixture official page request accepted; exit=${openerExit}');setTimeout(()=>process.exit(${openerExit}),${openerExit===0?1800:0})`],{stdio:['ignore','pipe','pipe']});let stdout='',stderr='';child.stdout.on('data',chunk=>{stdout+=chunk});child.stderr.on('data',chunk=>{stderr+=chunk});spec.signal.addEventListener('abort',()=>child.kill('SIGTERM'),{once:true})
  return {done:new Promise(resolve=>child.once('exit',(exitCode,signal)=>resolve({exitCode,signal}))),collected:{stdout:{readFrom:(offset:number)=>({text:stdout.slice(offset),nextOffset:stdout.length})},stderr:{readFrom:(offset:number)=>({text:stderr.slice(offset),nextOffset:stderr.length})}}}
 }} as never)
 applyExternalToolsHost(hostCtx)
 globalThis.fetch=(async(input:any,init?:RequestInit)=>{const path=String(input),body=init?.body?JSON.parse(String(init.body)):undefined;calls.push({path,body});if(path.includes('/state'))return Response.json({...state(),installJobs:hostCtx.jobs.list().map(row=>({jobId:String(row.id),registryId:row.registryId??null,status:row.status,label:row.label,progress:row.progress??null,detail:row.detail??null}))});const handler=routes.get(path.split('?')[0]!);if(!handler)throw Error('REGISTERED_ROUTE_MISSING');return await handler(new Request('http://fixture.invalid'+path,init))}) as typeof fetch
 const {createRoot}=await import('react-dom/client'),root=createRoot(document.getElementById('root')!),{act}=React
 const native=()=>React.createElement(PluginInventorySettingsTab,{t:(key:string)=>inventoryEn[key as keyof typeof inventoryEn]??key,list:async()=>({entries:[{entryId:'native-fixture',moduleName:'@fixture/native-existing',enabled:true,fiberPhase:'active',meta:{title:{en:'Native existing plugin',zh:'原有原生插件'}}}],agentPresets:[]}),presetName:(row:any)=>row.name??row.id,resolveText:(text:any)=>typeof text==='string'?text:text.en,useClientSync:(select:any)=>select({syncing:false,failures:[]}),retryClient:()=>{}} as any)
 try{
  function NativeSettingsHarness(){
   const [activeId,setActiveId]=React.useState('plugins')
   const renderSection=(id:string)=>{if(id==='plugins')return native();if(id==='agent-presets')return React.createElement(AgentPresetSection,{t:(key:string)=>presetEn[key as keyof typeof presetEn]??key,useAgentPresetSection:(select:any)=>select({status:'ready',error:null,saving:false,rows:[{id:'standard',isDefault:true},{id:'ptc'},{id:'minimal'},{id:'cordis'},{id:'existing-custom',name:'Existing custom mod',description:'Preserved declaration'}],view:null}),useDeveloperTools:(select:any)=>select(true),load:async()=>{presetLoads++},view:async()=>{},closeView:()=>{},makeDefault:async()=>{},startCreatorDraft:()=>{creatorRequests++},close:()=>{}} as any);const entry=entries.find(row=>row.id===id);return entry?React.createElement(entry.component,{...entry.inject(),key:entry.id}):null}
   return React.createElement(SettingsRoot,{wide:true,t:(key:string)=>key,useDocumentPortal:()=>({children}:any)=>children,useStore:(select:any)=>select({open:true,activeId}),actions:{open:()=>{},close:()=>{},select:setActiveId,openSection:setActiveId},useSections:(select:any)=>select(rows),useShortcuts:(select:any)=>select([]),useDesktopUpdate:(select:any)=>select({}),useConnectionState:(select:any)=>select('connected'),useOnboardingSteps:(select:any)=>select([]),useSessions:(select:any)=>select({phase:'ready',byId:{fixture:{retainedBy:{mainView:1},blank:false}}}),openDesktopUpdate:()=>{},reconnect:()=>{},renderFactorySlot:(_name:string,owner:any)=>renderSection(owner?.id),renderSlot:(name:string,_owner:unknown,options?:{only:string;fallback?:unknown})=>{if(name==='settings.section')return renderSection(options?.only??'');if(name==='settings.header')return 'Settings';if(name==='settings.close')return 'Close';return options?.fallback??null}} as any)
  }
  await act(async()=>{root.render(React.createElement(NativeSettingsHarness));await new Promise(r=>setTimeout(r,0))})
  const nav=(text:string)=>[...document.querySelectorAll<HTMLButtonElement>('nav button')].find(row=>row.textContent===text)!
  expect([...document.querySelectorAll('nav button')].map(row=>row.textContent)).toEqual(['General','Models','Plugin list','Integrations','Agent presets','Physics engine','Robot library','Downloads'])
  await act(async()=>{nav('Agent presets').click();await new Promise(r=>setTimeout(r,0))})
  for(const text of ['Standard mode','PTC mode','Minimal mode','Creator mode','Existing custom mod'])expect(document.body.textContent).toContain(text)
  expect(presetLoads).toBe(1);await act(async()=>{[...document.querySelectorAll<HTMLButtonElement>('button')].find(row=>row.textContent?.includes('Let the agent help me create a preset'))!.click()});expect(creatorRequests).toBe(1)
  await act(async()=>{nav('Plugin list').click();await new Promise(r=>setTimeout(r,0))})
  expect(nav('Plugin list').getAttribute('aria-current')).toBe('true')
  await act(async()=>{[...document.querySelectorAll<HTMLButtonElement>('button')].find(row=>row.textContent?.startsWith('Global plugins'))!.click()})
  expect(document.body.textContent).toContain('Native existing plugin')
  await act(async()=>{nav('Integrations').click();await new Promise(r=>setTimeout(r,0))})
  expect(document.querySelector('[aria-label="Optional packages"]')).toBeNull()
  const findButton=(text:string)=>[...document.querySelectorAll<HTMLButtonElement>('.lya-settings button')].find(row=>row.textContent===text)!
  const tick=async()=>{await new Promise(r=>setTimeout(r,0))}
  const click=async(node:HTMLElement)=>{if(!node)throw Error('UI target missing; buttons='+[...document.querySelectorAll('button')].map(x=>x.textContent).join('|'));await act(async()=>{node.click();await tick()})}
  const refresh=()=>click(document.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!)
  const openDocumentButton=findButton('Native MCP configuration')
  await click(openDocumentButton);expect(documentCalls).toBe(1);expect(document.body.textContent).not.toContain('without inject')
  documentFailure=true;await click(openDocumentButton);expect(documentCalls).toBe(2);expect(document.body.textContent).toContain('Native configuration document open failed');documentFailure=false
  documentGate=new Promise<void>((_resolve,reject)=>{rejectDocument=reject})
  await click(openDocumentButton);expect(documentCalls).toBe(3);expect(openDocumentButton.disabled).toBe(true)
  await click(openDocumentButton);expect(documentCalls).toBe(3)
  const inspectWhileDocumentPending=document.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;expect(inspectWhileDocumentPending.disabled).toBe(false)
  const pendingStateReads=calls.filter(row=>row.path.includes('/state')).length;await refresh();expect(calls.filter(row=>row.path.includes('/state')).length).toBeGreaterThan(pendingStateReads)
  // 页面切换使用原slot键，待完成原生文档请求不会被软件下载锁阻断。
  await act(async()=>{rejectDocument(new Error('Late native document opener failure'));await tick()});expect(document.body.textContent).toContain('Late native document opener failure');expect(openDocumentButton.disabled).toBe(false);documentGate=undefined
  await click(openDocumentButton);expect(documentCalls).toBe(4);expect(document.body.textContent).not.toContain('Late native document opener failure')
  await click(nav('Downloads'))
  const software=document.querySelector<HTMLElement>('[aria-label="Optional packages"]');expect(software).not.toBeNull();expect(software!.closest('details:not([open])')).toBeNull()
  for(const name of ['Blender','Unity','SAM 3D Objects','FastGS'])expect(software!.textContent).toContain(name)
  const openPackage=(text:string)=>click([...document.querySelectorAll<HTMLButtonElement>('.lya-settings-list-row')].find(row=>row.querySelector('.lya-settings-row-name')?.textContent===text)!)
  await openPackage('Blender');expect(document.querySelector('h2')?.textContent).toBe('Blender');expect(findButton('Open official installer').disabled).toBe(false)
  await act(async()=>{findButton('Open official installer').click();await waitForJob(1)})
  expect(calls.find(row=>row.path.endsWith('/acquire'))?.body).toMatchObject({id:'blender'});expect(modelCalls).toBe(0)
  const job=hostCtx.jobs.list()[0]!,stateReads=calls.filter(row=>row.path.includes('/state')).length;await act(async()=>{await hostCtx.jobs.wait(job.id,3000)})
  expect(calls.some(row=>row.path.includes('/job?'))).toBe(true);expect(calls.filter(row=>row.path.includes('/state'))).toHaveLength(stateReads)
  await refresh();expect(document.body.textContent).toContain(String(job.id));expect(document.body.textContent).toContain('not installed automatically')
  const activityRow=(name:string)=>[...document.querySelectorAll<HTMLHeadingElement>('h3')].find(row=>row.textContent===name)?.parentElement?.parentElement
  expect(activityRow(job.label)).toBeDefined();expect(document.body.textContent).not.toContain(String(job.registryId))
  await click(findButton('View output'));expect(document.body.textContent).toContain('Fixture official page request accepted')
  await click(findButton('Downloads'));await openPackage('Unity');openerExit=17
  await act(async()=>{findButton('Open official installer').click();await waitForJob(2)})
  const failed=hostCtx.jobs.list().find(row=>row.id!==job.id)!;await hostCtx.jobs.wait(failed.id,3000);await refresh()
  expect(document.body.textContent).toContain('Official download page could not be opened (exit 17)');expect(document.body.textContent).not.toContain('官方下载页面未能打开');expect(modelCalls).toBe(0);expect(documentCalls).toBe(4)
  const unityRow=activityRow(failed.label);expect(unityRow).toBeDefined()
  await click(unityRow!.querySelector<HTMLButtonElement>('button')!)
  expect(activityRow(job.label)!.querySelector('pre')?.textContent).toContain('exit=0')
  expect(activityRow(job.label)!.querySelector('pre')?.textContent).not.toContain('exit=17')
  expect(unityRow!.querySelector('pre')?.textContent).toContain('exit=17')
  expect(unityRow!.querySelector('pre')?.textContent).not.toContain('exit=0')
  await act(async()=>{nav('Plugin list').click();await new Promise(r=>setTimeout(r,0))});expect(nav('Plugin list').getAttribute('aria-current')).toBe('true');await act(async()=>{[...document.querySelectorAll<HTMLButtonElement>('button')].find(row=>row.textContent?.startsWith('Global plugins'))!.click();await new Promise(r=>setTimeout(r,0))});expect(document.body.textContent).toContain('Native existing plugin')
 }finally{await act(async()=>root.unmount());removeController();await hostCtx.fiber.dispose();await clientCtx.fiber.dispose();dom.window.close();await rm(nativeDir,{recursive:true,force:true});for(const[key,descriptor]of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key)}}
})
