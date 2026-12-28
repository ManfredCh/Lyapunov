/** 走原生 MuJoCoProvider 进程和真实 RGB。物体颜色、相机方位与遮挡是合成夹具。 */
import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MuJoCoProvider } from '../src/provider.ts'
import type { SceneSnapshot } from '../../lyapunov-contracts/src/types.ts'

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const pythonPath = process.env.LYAPUNOV_MUJOCO_PYTHON ?? join(root, '.runtime/sim-python/bin/python')
const available = existsSync(pythonPath)
const testReal = available ? test : test.skip
function scene(revision: number, side = 1): SceneSnapshot {
  const xml = (id: string, body: string) => ({
    entityId: id, name: id, resources: [],
    transform: { position:[0, 0, 0] as [number,number,number], quaternion:[0,0,0,1] as [number,number,number,number], scale:[1,1,1] as [number,number,number] },
    components: { mujoco:{ rootBody:'root', xml:'<mujoco><worldbody><body name="root">'+body+'</body></worldbody></mujoco>' } },
  })
  return {
    sceneId:'live-color', revision, coordinates:{ units:'m', upAxis:'Z', handedness:'right', quaternion:'xyzw' },
    entities: [
      xml('agent', '<geom type="sphere" size=".04" rgba=".5 .5 .5 1"/>' +
        '<camera name="eye" pos=".2 0 .43" xyaxes="0 -1 0 0 0 1" fovy="55"/>'),
      xml('target', '<camera name="remote" pos="0 0 2"/>' +
        '<geom type="box" size=".04 .12 .12" pos="2 ' + .42 * side + ' .32" rgba="1 0 0 1"/>' +
        '<geom type="box" size=".04 .05 .05" pos="2 ' + -.7 * side + ' .32" rgba="1 0 0 1"/>' +
        '<geom type="sphere" size=".12" pos="2 ' + -.3 * side + ' .32" rgba="0 1 0 1"/>'),
    ],
  }
}

testReal('真实 RGB 锁定最大色块，机位和代次隔离，反复观测不推进时钟', async () => {
  const sim = new MuJoCoProvider({ pythonPath })
  const dir = await mkdtemp(join(tmpdir(),'track-rgb-'))
  try {
    const first = await sim.open(scene(1), {clock:'manual',ground:false})
    const second = await sim.open(scene(1,-1), {clock:'manual',ground:false})
    const opts = {entityId:'agent',expectedGeneration:first.worldGeneration,color:'red',camera:'@body'} as const
    const sample = (extra:Partial<Parameters<typeof sim.trackColor>[1]>={}) => sim.trackColor(first.worldId,{...opts,...extra})
    const t0 = performance.now()
    const red = await sample()
    const initialMs = performance.now()-t0
    console.log('colorTrack',red)
    expect(red).toMatchObject({worldId:first.worldId,generation:first.worldGeneration,sceneRevision:1,stepIndex:0})
    expect(red.x!).toBeLessThan(-.25)
    expect(red.area).toBeGreaterThan(.008)
    expect((await sample({color:'green'})).x!).toBeGreaterThan(.15)
    expect(await sample({color:'blue'})).toMatchObject({x:null,area:0})
    expect((await sample({camera:'eye'})).x!).toBeLessThan(-.2)
    expect((await sample({camera:'agent/eye'})).x!).toBeLessThan(-.2)
    expect((await sample({camera:'free'})).stepIndex).toBe(0)
    await expect(sample({camera:'remote'})).rejects.toMatchObject({code:'TRACK_CAMERA_MISMATCH'})
    await expect(sample({camera:'bad'})).rejects.toMatchObject({code:'CAMERA_NOT_FOUND'})
    await expect(sample({entityId:'missing'})).rejects.toMatchObject({code:'ENTITY_NOT_SIMULATED'})
    await expect(sample({expectedGeneration:first.worldGeneration+1})).rejects.toMatchObject({code:'STALE_GENERATION'})
    await expect(sample({color:'yellow' as 'red'})).rejects.toMatchObject({code:'INVALID_ARGUMENT'})
    const mirrored = await sim.trackColor(second.worldId,{...opts,expectedGeneration:second.worldGeneration})
    expect(mirrored.x!).toBeGreaterThan(.25)
    expect(await sample()).toEqual(red)
    const latencies = []
    for (let i=0;i<32;i++){
      const tic=performance.now()
      const p=await sample()
      latencies.push(performance.now()-tic)
      expect(p).toEqual(red)
    }
    latencies.sort((a,b)=>a-b)
    console.log('S1_TRACK_MS',JSON.stringify({initialMs,n:latencies.length,median:latencies[16],p95:latencies[30],maximum:latencies.at(-1)}))
    const capture = async () => {
      const cap = await sim.capture(first.worldId,{outputDir:dir,cameraName:'eye',width:240,height:180})
      return readFile(fileURLToPath((cap.rgb as {uri:string}).uri))
    }
    const bytes=await capture()
    expect(await sample()).toEqual(red)
    expect((await capture()).equals(bytes)).toBe(true)
    expect((await sim.observe(first.worldId)).stepIndex).toBe(0)
    const updated=await sim.sync(first.worldId,scene(2,-1),{forceRebuild:true})
    await expect(sample()).rejects.toMatchObject({code:'STALE_GENERATION'})
    const after=await sample({expectedGeneration:updated.worldGeneration})
    expect(after.sceneRevision).toBe(2)
    expect(after.x!).toBeGreaterThan(.25)
    await sim.close(first.worldId)
    await expect(sample()).rejects.toMatchObject({code:'WORLD_NOT_FOUND'})
    expect(await sim.trackColor(second.worldId,{...opts,expectedGeneration:second.worldGeneration})).toEqual(mirrored)
    await sim.close(second.worldId)
  } finally {
    await sim.dispose()
    await rm(dir,{recursive:true,force:true})
  }
}, 60_000)

testReal('S2 内存 PNG 与相同机位原有 capture 逐字节一致，交错采图不污染 S1', async () => {
  const sim = new MuJoCoProvider({ pythonPath })
  const dir = await mkdtemp(join(tmpdir(),'control-rgb-'))
  try {
    const world = await sim.open(scene(1),{clock:'manual',ground:false})
    const opts = {entityId:'agent',expectedGeneration:world.worldGeneration,camera:'free'}
    const shot = (camera:string) => sim.captureControlRgb(world.worldId,{ ...opts, camera })
    const capture = async (camera?:string) => {
      const cap = await sim.capture(world.worldId,{outputDir:dir,...(camera?{cameraName:camera}:{}),width:512,height:384})
      return readFile(fileURLToPath((cap.rgb as {uri:string}).uri))
    }
    const tic = performance.now()
    const free = await shot('free')
    const cold=performance.now()-tic
    expect(free).toMatchObject({worldId:world.worldId,generation:world.worldGeneration,sceneRevision:1,stepIndex:0})
    expect((await capture()).equals(free.png)).toBe(true)
    const named=await shot('eye')
    expect((await capture('eye')).equals(named.png)).toBe(true)
    const body=await shot('@body')
    expect(Buffer.from(body.png).equals(named.png)).toBe(false)
    expect(Buffer.from(body.png).equals(free.png)).toBe(false)
    expect(Buffer.from((await shot('free')).png).equals(free.png)).toBe(true)
    await expect(shot('remote')).rejects.toMatchObject({code:'TRACK_CAMERA_MISMATCH'})
    await expect(shot('unknown')).rejects.toMatchObject({code:'CAMERA_NOT_FOUND'})
    const track = () => sim.trackColor(world.worldId,{...opts,camera:'eye',color:'red'})
    const before = await track()
    const latencies=[]
    for (let i=0;i<16;i++) {
      const t=performance.now()
      const now=await shot('eye')
      latencies.push(performance.now()-t)
      expect(Buffer.from(now.png).equals(named.png)).toBe(true)
      expect(await track()).toEqual(before)
    }
    latencies.sort((a,b)=>a-b)
    console.log('S2_RGB_MS',JSON.stringify({cold,n:latencies.length,median:latencies[8],maximum:latencies.at(-1)}))
    await sim.adjustCamera(world.worldId, {cameraName:'eye',expectedGeneration:world.worldGeneration,positionM:[.2,.6,.43],referenceFrame:'world'})
    expect((await track()).x!).toBeGreaterThan(0)
    const moved=await shot('eye')
    expect((await capture('eye')).equals(moved.png)).toBe(true)
    expect(Buffer.from(moved.png).equals(named.png)).toBe(false)
    expect(Buffer.from((await shot('free')).png).equals(free.png)).toBe(true)
    await sim.adjustCamera(world.worldId, {cameraName:'eye',expectedGeneration:world.worldGeneration,clear:true})
    expect(await track()).toEqual(before)
    expect(Buffer.from((await shot('eye')).png).equals(named.png)).toBe(true)
    expect((await sim.observe(world.worldId)).stepIndex).toBe(0)
    const fresh = await sim.sync(world.worldId,scene(2,-1),{forceRebuild:true})
    await expect(shot('eye')).rejects.toMatchObject({code:'STALE_GENERATION'})
    const changed=await sim.captureControlRgb(world.worldId,{...opts,camera:'eye',expectedGeneration:fresh.worldGeneration})
    expect(changed.sceneRevision).toBe(2)
    expect(Buffer.from(changed.png).equals(named.png)).toBe(false)
    await sim.close(world.worldId)
  } finally {
    await sim.dispose()
    await rm(dir,{recursive:true,force:true})
  }
},60_000)

testReal('真实关节转动后，随体镜头的目标横偏改变，旧像素不会重用', async () => {
  const sim=new MuJoCoProvider({pythonPath})
  const snap=scene(1)
  snap.entities[0]!.components.mujoco = {
    rootBody:'root',
    xml:'<mujoco><compiler angle="radian" autolimits="true"/><worldbody><body name="root">' +
      '<joint name="yaw" type="hinge" axis="0 0 1" range="-1.2 1.2" damping="2" armature=".05"/>' +
      '<geom type="box" size=".07 .06 .05" mass="1" rgba=".5 .5 .5 1"/>' +
      '</body></worldbody><actuator><position name="yaw-position" joint="yaw" kp="180" kv="25"/></actuator></mujoco>',
  }
  try {
    const w=await sim.open(snap,{clock:'manual',ground:false,timestepS:.002})
    const args={entityId:'agent',expectedGeneration:w.worldGeneration,camera:'@body',color:'red'} as const
    const a=await sim.trackColor(w.worldId,args)
    expect(a.x!).toBeLessThan(-.25)
    const action=await sim.execute(w.worldId,{actionId:'yaw',kind:'joint',entityId:'agent',expectedGeneration:w.worldGeneration,
      jointNames:['yaw'],positions:[.4],durationS:.4,settleTimeS:.6,tolerance:.01})
    expect(action.status).toBe('completed')
    const b=await sim.trackColor(w.worldId,args)
    const state=await sim.observe(w.worldId)
    console.log('S1_ROTATE',JSON.stringify([a,b]))
    expect(b.stepIndex).toBeGreaterThan(a.stepIndex)
    expect(b.stepIndex).toBe(state.stepIndex)
    expect(b.x!).toBeGreaterThan(.15)
    expect((await sim.captureControlRgb(w.worldId,args)).stepIndex).toBe(b.stepIndex)
    await sim.close(w.worldId)
  } finally {await sim.dispose()}
},60_000)
