import {spawnSync} from "node:child_process"
import {expect,test} from "bun:test"
import {mkdtemp,rm} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {runtimePaths} from "../packages/lyapunov-product-bundle/src/runtime-paths.ts"
import {backendEnvironment} from "./profile.ts"
import {runtimePluginInsert,publicChooserHome} from "./runtime-patch.ts"
import {guestModelRows} from "../packages/lyapunov-product-bundle/src/guest-runtime.ts"
import {applyEntryPatches} from "@deepseek-ai/cordis-plugin-include"

test("guest 与 formal/developer 有真实独立路径，拒绝账号伪装",()=>{
  const root=join(tmpdir(),"guest-path-fixture"),guest=runtimePaths({root,mode:"guest"}),formal=runtimePaths({root,mode:"formal",accountId:"fixture"})
  expect(guest.root).toBe(join(root,"guest"));expect(guest.identity).toBe("guest")
  expect(guest.dshHome).not.toBe(formal.dshHome);expect(guest.workspaceRoot).not.toBe(formal.workspaceRoot)
  expect(()=>runtimePaths({root,mode:"guest",accountId:"fixture"})).toThrow("GUEST_ACCOUNT_FORBIDDEN")
})
test("guest 环境不搬模型Key、账户、启动hook，HOME与env文件策略来自同身份",async()=>{
  const root=await mkdtemp(join(tmpdir(),"lyapunov-guest-env-"))
  try{
    const paths=runtimePaths({root,mode:"guest"}),env=await backendEnvironment("guest",paths,{parent:{PATH:"/fixture/bin",HOME:"/foreign/home",DEEPSEEK_API_KEY:"fixture-only",LYAPUNOV_ACCOUNT_TOKEN:"fixture-only",OPENROUTER_API_KEY:"fixture-only",NODE_OPTIONS:"--import foreign-hook",DSH_HOME:"/foreign/dsh"}})
    expect(env.DEEPSEEK_API_KEY).toBeUndefined();expect(env.OPENROUTER_API_KEY).toBeUndefined();expect(env.LYAPUNOV_ACCOUNT_TOKEN).toBeUndefined();expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.HOME).toBe(join(paths.root,"private"));expect(env.USERPROFILE).toBe(env.HOME)
    if(process.platform==="win32"){
      expect(env.TEMP).toBe(join(paths.root,"private","tmp"))
      expect(env.TMP).toBe(env.TEMP)
    }
    expect(publicChooserHome({HOME:"/foreign/home"},"linux","/system/home")).toBe("/foreign/home")
    expect(env.DSH_HOME).toBe(paths.dshHome);expect(env.DSH_ENV_FILES).toBe("disabled");expect(env.DSH_PERMISSION_MODE).toBe("workspace-write");expect(env.HF_ENDPOINT).toBe("https://hf-mirror.com")
  }finally{await rm(root,{recursive:true,force:true})}
})
test("guest 装配本地owner，中央生成分享与隐藏模型provider不装配",()=>{
  const rows=runtimePluginInsert({mode:"guest",surface:"web",sceneRoot:"/fixture/guest",engine:"none",grasp:"none"}),names=rows.map(row=>row.id)
  expect(names).toContain("lyapunov-scene-kit");expect(names).toContain("lyapunov-shell");expect(names).toContain("lyapunov-desktop-lifecycle")
  for(const name of ["lyapunov-lyapunov-api-client","lyapunov-lyapunov-share","lyapunov-generate-image","lyapunov-generate-tripo","lyapunov-generate-hunyuan","lyapunov-generate-marble"]){expect(names).not.toContain(name)}
  expect(guestModelRows("/fixture/guest/dsh")).toContainEqual({id:"agent-default-model",config:{initiallyUnconfigured:true,manualOnlyPresentation:"guest"}})
  expect(guestModelRows("/fixture/guest/dsh")).toContainEqual({id:"llm-pi-ai",disabled:false,config:{providers:{},requireCompositionPolicy:true}})
  expect(rows.find(row=>row.id==="lyapunov-policy-registry")?.config?.guest).toBe(true)
  expect(rows.find(row=>row.id==="lyapunov-lyapunov-mcp-extras")?.config?.guest).toBe(true)
})
test("guest 使用原生 include 替换唯一 credential owner并开启空自有provider及Models",()=>{
  const warnings:string[]=[]
  const baseline=[{id:"settings",name:"@deepseek-ai/dsh-settings-file"},{id:"credentials",name:"@deepseek-ai/dsh-credentials-local"},...["agent-default-model","llm-deepseek","llm-pi-ai","web-search-deepseek","session-title-llm","ui-settings-models"].map(id=>({id,name:id,disabled:true}))]
  const effective=applyEntryPatches(baseline,guestModelRows("/fixture/guest/dsh"),message=>warnings.push(message)).data
  expect(warnings).toEqual([])
  expect(effective.find(row=>row.id==="credentials")?.disabled).toBe(true)
  expect(effective.filter(row=>!row.disabled).map(row=>row.name)).toEqual(["@deepseek-ai/dsh-settings-file","llm-pi-ai","ui-settings-models","@lyapunov/desktop/guest-credentials"])
})


test('隔离Host继承实际桌面窄环境但保持HOME隔离且不透传未知秘密',async()=>{
 const root=await mkdtemp(join(tmpdir(),'guest-desktop-env-'))
 try{
  const parent={HOME:'/actual/desktop-home',DISPLAY:':1',XAUTHORITY:'/run/user/1000/gdm/Xauthority',AT_SPI_BUS_ADDRESS:'unix:path=/actual/accessibility/bus',XDG_SESSION_TYPE:'x11',XDG_CURRENT_DESKTOP:'ubuntu:GNOME',NIRI_SOCKET:'/run/user/1000/niri.sock',DBUS_SESSION_BUS_ADDRESS:'unix:path=/run/user/1000/bus',UNKNOWN_SECRET:'must-not-cross'}
  const env=await backendEnvironment('guest',runtimePaths({root,mode:'guest'}),{parent,isolated:true})
  for(const key of ['DISPLAY','XAUTHORITY','AT_SPI_BUS_ADDRESS','XDG_SESSION_TYPE','XDG_CURRENT_DESKTOP','NIRI_SOCKET','DBUS_SESSION_BUS_ADDRESS'] as const)expect(env[key]).toBe(parent[key])
  expect(env.HOME).not.toBe(parent.HOME);expect(env.UNKNOWN_SECRET).toBeUndefined()
  expect(env.COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP).toBe('1')
  const optedOut=await backendEnvironment('guest',runtimePaths({root,mode:'guest'}),{parent:{...parent,COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP:'0'},isolated:true})
  expect(optedOut.COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP).toBe('0')
 }finally{await rm(root,{recursive:true,force:true})}
})

test('Guest与local真实Host窄环境转发合法人体计算设备，非法值与未设置均不落进Host',async()=>{
 const root=await mkdtemp(join(tmpdir(),'human-device-env-'))
 try{for(const mode of ['guest','local'] as const){
  const paths=runtimePaths({root,mode})
  const cuda=await backendEnvironment(mode,paths,{parent:{PATH:process.env.PATH,LYAPUNOV_HUMAN_COMPUTE_DEVICE:' cuda:0 '},isolated:true})
  expect(cuda.LYAPUNOV_HUMAN_COMPUTE_DEVICE).toBe('cuda:0')
  const cpu=await backendEnvironment(mode,paths,{parent:{PATH:process.env.PATH,LYAPUNOV_HUMAN_COMPUTE_DEVICE:'cpu'},isolated:true})
  expect(cpu.LYAPUNOV_HUMAN_COMPUTE_DEVICE).toBe('cpu')
  const invalid=await backendEnvironment(mode,paths,{parent:{PATH:process.env.PATH,LYAPUNOV_HUMAN_COMPUTE_DEVICE:'cuda:1'},isolated:true})
  expect('LYAPUNOV_HUMAN_COMPUTE_DEVICE' in invalid).toBe(false)
  const unset=await backendEnvironment(mode,paths,{parent:{PATH:process.env.PATH},isolated:true})
  expect('LYAPUNOV_HUMAN_COMPUTE_DEVICE' in unset).toBe(false)
 }}finally{await rm(root,{recursive:true,force:true})}
})

test('formal 与 guest 转发显式人体资源和 SOMA 路径，保留交叉模式隔离',async()=>{
 const root=await mkdtemp(join(tmpdir(),'avatar-root-env-'))
 try{const account={apiUrl:'https://models.example.invalid',token:'fixture-token'} as never
 for(const mode of ['formal','guest'] as const){
  const paths=mode==='formal'?runtimePaths({root,mode,accountId:'fixture'}):runtimePaths({root,mode})
  const forwarded=await backendEnvironment(mode,paths,{account,parent:{PATH:process.env.PATH,LYAPUNOV_HUMAN_AVATAR_ROOT:'/opt/custom-avatars',LYAPUNOV_SOMA_MODEL_DIR:'/opt/soma-model',LYAPUNOV_SOMA_PYTHON:'/opt/soma/bin/python',UNRELATED_LOCAL_OVERRIDE:'must-not-cross'},isolated:true})
  expect(forwarded.LYAPUNOV_HUMAN_AVATAR_ROOT).toBe('/opt/custom-avatars')
  expect(forwarded.LYAPUNOV_SOMA_MODEL_DIR).toBe('/opt/soma-model')
  expect(forwarded.LYAPUNOV_SOMA_PYTHON).toBe('/opt/soma/bin/python')
  expect('UNRELATED_LOCAL_OVERRIDE' in forwarded).toBe(false)
  const unset=await backendEnvironment(mode,paths,{account,parent:{PATH:process.env.PATH},isolated:true})
  expect('LYAPUNOV_HUMAN_AVATAR_ROOT' in unset).toBe(false)
  expect('LYAPUNOV_SOMA_MODEL_DIR' in unset).toBe(false)
  expect('LYAPUNOV_SOMA_PYTHON' in unset).toBe(false)
 }}finally{await rm(root,{recursive:true,force:true})}
})

test('Guest与local真实Host窄环境保留显式USD解释器，子进程不回落且未知秘密仍隔离',async()=>{
 const root=await mkdtemp(join(tmpdir(),'usd-host-env-'))
 try{for(const mode of ['guest','local'] as const){
  const selected='/selected/usd-runtime/bin/python',env=await backendEnvironment(mode,runtimePaths({root,mode}),{parent:{PATH:process.env.PATH,LYAPUNOV_USD_PYTHON:'  '+selected+'  ',OTHER_SECRET:'must-not-cross'},isolated:true})
  const child=spawnSync(process.execPath,['-e','console.log(JSON.stringify({usd:process.env.LYAPUNOV_USD_PYTHON,secret:process.env.OTHER_SECRET??null}))'],{env,encoding:'utf8'})
  expect(child.status).toBe(0);expect(JSON.parse(child.stdout)).toEqual({usd:selected,secret:null})
 }}finally{await rm(root,{recursive:true,force:true})}
})
