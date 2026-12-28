/** 原生 MuJoCo 像素经模型回环接口传递。仅检测框由本机测试服务按约定返回。 */
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'
import { MuJoCoProvider } from '../src/provider.ts'
import type { SceneSnapshot } from '../../lyapunov-contracts/src/types.ts'

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const pythonPath = process.env.LYAPUNOV_MUJOCO_PYTHON ?? join(root, '.runtime/sim-python/bin/python')
const testReal = existsSync(pythonPath) ? test : test.skip
const scene = (revision:number):SceneSnapshot => ({
  sceneId:'object-camera',revision,coordinates:{units:'m',upAxis:'Z',handedness:'right',quaternion:'xyzw'},
  entities:[{entityId:'agent',name:'agent',resources:[],
    transform:{position:[0,0,0],quaternion:[0,0,0,1],scale:[1,1,1]},
    components:{mujoco:{rootBody:'root',xml:'<mujoco><worldbody><body name="root">'+
      '<geom type="sphere" size=".04"/><geom type="box" size=".04 .14 .14" pos="2 .4 .32" rgba="1 0 0 1"/>'+
      '</body></worldbody></mujoco>'}}}],
})

testReal('真图传入回环服务，推理中不阻塞停止，世界替换后拒收旧结果',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'track-object-'))
  const keyPath=join(dir,'fixture')
  await writeFile(keyPath,randomUUID(),{mode:0o600})
  let heard!:()=>void, release!:()=>void
  const received=new Promise<void>(resolve=>{heard=resolve})
  const gate=new Promise<void>(resolve=>{release=resolve})
  const queries:string[]=[]
  let image=Buffer.alloc(0)
  const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
    const body=await request.json() as {messages:[unknown,{content:[{image_url:{url:string}},{text:string}]}]}
    const [photo,description]=body.messages[1].content
    const query=JSON.parse(description.text).query
    queries.push(query)
    image=Buffer.from(photo.image_url.url.split(',')[1]!,'base64')
    if(query==='旧目标'){heard();await gate}
    if(query==='延迟目标') await new Promise(resolve=>setTimeout(resolve,1300))
    const bbox_2d=query==='桌子'?null:[100,200,300,600]
    return Response.json({model:'fixture',choices:[{finish_reason:'stop',
      message:{role:'assistant',content:JSON.stringify({bbox_2d})}}]})
  }})
  const sim=new MuJoCoProvider({pythonPath,launch:async input=>({
    argv:[input.pythonPath,'-u',input.workerPath],
    env:{...input.env,LYAPUNOV_S1_URL:'http://127.0.0.1:'+server.port+'/v1',
      LYAPUNOV_S1_MODEL:'fixture',LYAPUNOV_S1_KEY_FILE:keyPath},
    facts:{sessionId:'test',mode:'workspace-write',workspaceRoot:dir,writableRoot:dir,runtimeRoot:dir},
  })})
  try{
    const {worldId,worldGeneration}=await sim.open(scene(1),{clock:'manual',ground:false})
    const args={entityId:'agent',expectedGeneration:worldGeneration,camera:'@body'}
    const sample=(query:string)=>sim.trackObject(worldId,{...args,query})
    const mixed={...args,query:'红盒',color:'red'} as const
    await expect(sim.trackColor(worldId,mixed)).rejects.toThrow('S1_OBJECT_QUERY_INVALID')
    await expect(sim.trackObject(worldId,mixed)).rejects.toThrow('S1_OBJECT_QUERY_INVALID')
    await expect(sample('')).rejects.toThrow('S1_OBJECT_QUERY_INVALID')
    await expect(sim.trackObject(worldId,{...args,expectedGeneration:worldGeneration+1,query:'红盒'}))
      .rejects.toMatchObject({code:'STALE_GENERATION'})
    expect(await sample('红盒')).toMatchObject({worldId,generation:worldGeneration,sceneRevision:1,stepIndex:0,x:-.6,area:.08})
    expect(queries).toEqual(['红盒'])
    expect([image.readUInt32BE(16),image.readUInt32BE(20)]).toEqual([320,240])
    // 本机模型输入编码器用单个 IDAT、RGB8、每行 filter 0。检查传来的真实红色像素。
    const rows=inflateSync(image.subarray(41,41+image.readUInt32BE(33)))
    let red=0
    for(let y=0;y<240;y++) for(let x=0;x<320;x++){
      const i=y*961+1+x*3
      if(rows[i]!>60 && rows[i]!>2*rows[i+1]! && rows[i]!>2*rows[i+2]!) red++
    }
    expect(red).toBeGreaterThan(200)
    expect(red).toBeLessThan(10000)
    expect(await sample('桌子')).toMatchObject({x:null,area:0})
    const old=sample('旧目标').then(()=> 'unexpected',error=>error.code)
    await Promise.race([received,old.then(code=>{throw Error(code)})])
    await expect(sample('新目标')).rejects.toMatchObject({code:'S1_OBJECT_BUSY'})
    const start=performance.now()
    expect((await sim.stop(worldId)).stopped).toBe(true)
    expect((await sim.observe(worldId)).stepIndex).toBe(0)
    const stopped=performance.now()-start
    console.log('S1_OBJECT_STOP_AND_OBSERVE_MS',stopped)
    expect(stopped).toBeLessThan(750)
    await sim.sync(worldId,scene(2),{forceRebuild:true})
    release()
    expect(await old).toBe('STALE_GENERATION')
    const next=await sim.observe(worldId)
    const late=sim.trackObject(worldId,{...args,expectedGeneration:next.generation,query:'延迟目标'})
    await expect(late).rejects.toMatchObject({code:'S1_OBJECT_TIMEOUT'})
    expect(queries).toEqual(['红盒','桌子','旧目标','延迟目标'])
  }finally{
    release()
    await sim.dispose()
    await server.stop(true)
    await rm(dir,{recursive:true,force:true})
  }
},30_000)

/** 只加载在用的解析器，不连接真实服务。歧义/非法响应必须在返回运动方向前被拒绝。 */
testReal('开放词汇拒绝无效、歧义、跨源与非数值检测框，保留中英文物体名',async()=>{
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const check = String.raw`
import os,sys
sys.path.insert(0,sys.argv[1])
import track_object as backend
import json,numpy as np
def reject(fn, code):
    try:
        fn()
    except RuntimeError as exc:
        assert str(exc) == code
    else:
        raise AssertionError('未拒绝')
assert backend._box('{"bbox_2d":null}') is None
for payload in (
    '{"bbox_2d":null,"bbox_2d":[0,0,888,888]}','{"bbox_2d":NaN}',
    '{"bbox_2d":null,"label":"other"}','{"bbox_2d":null} trailing', '{}', 'null'):
    reject(lambda: backend._box(payload),'S1_OBJECT_INVALID_RESPONSE')
for bbox in ([1,2,1,4],[-1,0,100,100],[50,0,20,90],[1,0,1001,4],
             [0,False,1,2],[0,0,1.0,1],[1,2,3],[],[[20,45,30,60],[40,95,54,120]]):
    reject(lambda: backend._box(json.dumps({'bbox_2d':bbox})),'S1_OBJECT_INVALID_BOX')
os.environ.update(LYAPUNOV_S1_MODEL='fixture', LYAPUNOV_S1_KEY_FILE='/not-a-credential')
for url in ('https://example.org/v1','http://localhost:8080/v1','http://127.0.0.1:0/v1',
            'http://127.0.0.1:65536/v1','http://127.0.0.1:1234/v1?proxy=x',
            'http://127.0.0.1:1234/v1/chat/completions#x','http://127.0.0.1@evil.test:80/v1'):
    os.environ['LYAPUNOV_S1_URL']=url
    reject(backend.check_config,'S1_OBJECT_INVALID_CONFIG')
rgb=np.full((240,320,3),125,dtype=np.uint8)
for q in ('',None,' ','a'*121,'a\r\nb',{'query':'target'}):
    reject(lambda: backend.track_object(rgb,q),'S1_OBJECT_INVALID_QUERY')
backend._settings=lambda: (1,'fixture','unused')
queries=[]
def offline(port,model,key,payload):
    q=json.loads(json.loads(payload)['messages'][1]['content'][1]['text'])['query']
    queries.append(q)
    return {'带背靠的椅子':(100,100,300,500),'a rolling suitcase':(700,100,900,500),'针尖':(100,100,101,101)}.get(q)
backend._request=offline
assert np.allclose(backend.track_object(rgb,'带背靠的椅子'),(-.6,.08))
assert np.allclose(backend.track_object(rgb,'a rolling suitcase'),(.6,.08))
assert backend.track_object(rgb,'针尖')==(None,0.)
assert backend.track_object(rgb,'coffee cup')==(None,0.)
assert queries==['带背靠的椅子','a rolling suitcase','针尖','coffee cup']
print('valid')
`
  const {stdout} = await promisify(execFile)(pythonPath, ['-I','-B','-c',check,join(root,'packages/sim-mujoco/python')],{
    env:{PATH:process.env.PATH, CUDA_VISIBLE_DEVICES:'-1', OPENBLAS_NUM_THREADS:'2', OMP_NUM_THREADS:'2',
      HF_ENDPOINT:'https://hf-mirror.com', HF_HUB_OFFLINE:'1'},
    timeout:15_000,
  })
  expect(stdout.trim()).toBe('valid')
},20_000)
