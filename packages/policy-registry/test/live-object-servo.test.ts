import { expect, test } from 'bun:test'
import type { ColorTrackSample, SimWorlds } from '../../sim-contract/src/index.ts'
import type { Frame } from '../../lyapunov-contracts/src/types.ts'
import { ObjectGate } from '../src/object-gate.ts'
import { liveServo, liveOptions } from '../src/live-servo.ts'

const settings = { camera:'@body', color:'red', query:'黑色靠背椅', interval:2, targetArea:.12 } as const
const command = {seconds:1, vx:.2, vy:0, yaw:0}
const hold = {...command,vx:0}
const identity = {worldId:'w',generation:4,sceneRevision:9}
const frame = (i:number):Frame => ({...identity,stepIndex:10*i,simTime:i*.02,frameId:String(i),entities:[]})
const hit = (i:number):ColorTrackSample => ({...identity,stepIndex:10*i,x:0,area:.02})
function runner(trackObject: NonNullable<SimWorlds['trackObject']>) {
  const servo = liveServo({trackObject} as SimWorlds,'agent',settings)
  const controller = new AbortController()
  return {controller,servo,step:(i:number, patch:Partial<Frame>={}) =>
    servo.next({...frame(i),...patch},i,0,command,controller.signal)}
}

test('文字目标显式启用，拒绝空值、非法配置和颜色回退', () => {
  for (const query of [null,undefined,42,'',' ',' 桌子','桌\n子','椅\u200b子','椅\u00a0子','\ud800','椅'.repeat(121)]) {
    expect(()=>liveOptions({...settings,query} as typeof settings)).toThrow('POLICY_VISUAL_CONFIG_INVALID')
  }
  expect(liveOptions({...settings,query:'椅'.repeat(120)}).query).toHaveLength(120)
  expect(()=>liveOptions({...settings,color:undefined} as unknown as typeof settings)).toThrow()
  expect(()=>liveServo({trackColor:async()=>hit(0)} as unknown as SimWorlds,'agent',settings)).toThrow('POLICY_VISUAL_OBJECT_UNAVAILABLE')
})

test('仅使用已核对的原始帧，新图等待时保留短时有效值，未命中立即保持，重捕需要两次',async()=>{
  let count = 0
  let answer!: (sample: ColorTrackSample)=>void
  const {step,servo} = runner(async (id,input)=>{
    expect(id).toBe('w')
    expect(input).toEqual({entityId:'agent',expectedGeneration:4,camera:'@body',query:settings.query})
    count++
    if (count===1) return hit(0)
    if (count===2) return new Promise(resolve=>{answer=resolve})
    return hit(count*2-2)
  })
  expect(await step(0)).toMatchObject({command:hold,visual:{gate:'confirm',rawX:0,x:null,locked:false}})
  await step(1)
  expect((await step(2)).visual).toMatchObject({stepIndex:0,pending:true,sampled:false})
  answer({...hit(2),x:null,area:0})
  await new Promise(resolve=>setTimeout(resolve,0))
  expect(await step(3)).toMatchObject({command:hold,visual:{stepIndex:20,x:null,area:0,skill:'lost'}})
  expect((await step(4)).command).toEqual(hold)
  expect(await step(5)).toMatchObject({command:hold,visual:{skill:'confirm'}})
  expect((await step(6)).command).toEqual(hold)
  expect((await step(7)).command).toEqual(command)
  expect(servo.metrics()).toMatchObject({visualSamples:4,visualHolds:7})
})

test('改令时旧请求尚未结束或超时，先保持再重试，不继承旧运动',async()=>{
  for (const code of ['S1_OBJECT_BUSY','S1_OBJECT_TIMEOUT']) {
    let count=0
    const {step} = runner(async()=>{
      if (++count===1) throw Object.assign(Error(code),{code})
      return {...hit(2*count-2),x:-.6}
    })
    for (let i=0;i<5;i++) expect((await step(i)).command).toEqual(hold)
    expect((await step(5)).command).toEqual({...hold,yaw:.25})
    expect(count).toBe(3)
  }
})

test('模拟时间过期后即使旧图迟到也不能恢复运动',async()=>{
  let count=0
  const {step}=runner(async()=>hit(count++*2))
  await step(0)
  await step(1)
  await step(2)
  for (let i=3;i<=4;i++) {
    expect(await step(i,{simTime:1+i*.02})).toMatchObject({command:hold,visual:{stepIndex:null,x:null,area:0}})
  }
})

test('首帧等待有界，后续不阻塞，撤销不等待迟到结果',async()=>{
  let count=0
  const {step}=runner(async()=>{count++;return new Promise(()=>{})})
  const start=performance.now()
  expect((await step(0)).command).toEqual(hold)
  const after=performance.now()
  expect(after-start).toBeLessThan(1000)
  for(let i=1;i<6;i++) expect((await step(i)).command).toEqual(hold)
  expect(performance.now()-after).toBeLessThan(200)
  expect(count).toBe(1)
  const cancelled=runner(async()=>new Promise(()=>{}))
  const first=cancelled.step(0)
  cancelled.controller.abort(Error('用户停止'))
  await expect(first).rejects.toThrow('用户停止')
})

test('错误世界、过期代次、异常检测框与未授权服务均禁止输出运动',async()=>{
  for(const patch of [{worldId:'b'},{generation:3},{sceneRevision:8},{stepIndex:10},{x:NaN},{x:null},{area:0},{area:2}]) {
    const {step}=runner(async()=>({...hit(0),...patch}))
    await expect(step(0)).rejects.toThrow(/POLICY_VISUAL/)
  }
  const denied=runner(async()=>{throw Error('S1_OBJECT_NOT_CONFIGURED')})
  await expect(denied.step(0)).rejects.toThrow('S1_OBJECT_NOT_CONFIGURED')
  const changed=runner(async()=>hit(0))
  await changed.step(0)
  await expect(changed.step(1,{generation:5})).rejects.toThrow('POLICY_VISUAL_FRAME_MISMATCH')
})

test('墙钟过期后不得继续使用旧命中，同拍收发仍保持一次在途',async()=>{
  let count=0
  let finish!: (v:ColorTrackSample)=>void
  const {step} = runner(async()=>{
    if(++count===1) return hit(0)
    return new Promise(resolve=>{finish=resolve})
  })
  expect((await step(0)).command).toEqual(hold)
  await step(1)
  await step(2)
  await step(3)
  expect(count).toBe(2)
  finish(hit(2))
  await new Promise(resolve=>setTimeout(resolve,0))
  expect((await step(4)).visual).toMatchObject({sampled:true,stepIndex:20,pending:true})
  expect(count).toBe(3)
  await new Promise(resolve=>setTimeout(resolve,810))
  expect(await step(5)).toMatchObject({command:hold,visual:{sampled:false,stepIndex:null,x:null}})
  finish(hit(4))
  await new Promise(resolve=>setTimeout(resolve,0))
  expect(await step(6)).toMatchObject({command:hold,visual:{sampled:false,stepIndex:null,x:null}})
})

test('连续负观测后的两次同位置误报不能启动，真实持续重现可重新锁定',async()=>{
  let count=0
  const {step}=runner(async()=>{
    const n=count++
    const x = [null,null,null,-.48,-.49,null,-.45,-.44,-.43,-.42][n] ?? null
    return {...hit(2*n),x,area:x===null?0:.03}
  })
  for(let i=0;i<=16;i++){
    const tick=await step(i)
    expect(tick.command).toEqual(hold)
    if(i===9)expect(tick.visual).toMatchObject({rawX:-.49,rawArea:.03,x:null,locked:false,gate:'confirm'})
  }
  expect(await step(17)).toMatchObject({command:{vx:0,yaw:.25},visual:{locked:true,gate:'locked'}})
})

test('锁定后位置和面积离群、模糊无法切换身份，原目标重现需重新确认',async()=>{
  let n=0
  const sequence = [[-.52,.02],[-.53,.02],[.51,.02],[.5,.02],[-.52,.11],[null,0],[-.48,.02],[-.47,.02],[-.46,.02]]
  const {step}=runner(async()=>{
    const [x,area]=sequence[n]!
    return {...hit(2*n++),x:x!,area:area!}
  })
  const ticks=[]
  for(let i=0;i<=17;i++)ticks.push(await step(i))
  expect(ticks[0]).toMatchObject({command:hold,visual:{gate:'confirm',locked:false}})
  expect(ticks[3]).toMatchObject({command:{yaw:.25},visual:{gate:'locked'}})
  for (const [index,gate] of [[5,'position'],[7,'position'],[9,'area'],[11,'miss'],[13,'confirm']] as const)
    expect(ticks[index]).toMatchObject({command:hold,visual:{gate,locked:false,x:null}})
  for(let i=5;i<17;i++)expect(ticks[i]!.command).toEqual(hold)
  expect(ticks[17]).toMatchObject({command:{yaw:.25},visual:{gate:'locked'}})
})

test('相机自身偏航造成的横偏由取帧时姿态解释；相同跳变无姿态依据时拒绝',async()=>{
  for(const compensated of [true,false]) {
    let count=0
    const {step}=runner(async()=>({...hit(2*count),x:count++===0?-.5:0}))
    for(let i=0;i<=3;i++) {
      const yaw=compensated && i===2 ? .27 : 0
      const result=await step(i,{entities:[{entityId:'agent',transform:{
        position:[0,0,0],scale:[1,1,1],quaternion:[0,0,Math.sin(yaw/2),Math.cos(yaw/2)],
      }}]})
      if(i===3)expect(result).toMatchObject({command:compensated?command:hold,
        visual:{locked:compensated,gate:compensated?'locked':'position'}})
    }
  }
})

test('失联重捕和换令分离，已撤销指令不能替新目标计票',async()=>{
  let n=0
  const sim={trackObject:async(_id:string,{query}: {query:string})=>{
    const cycle=n++===0 ? 0 : n===2 ? 2 : 4
    return {...hit(cycle),x:query===settings.query?-.45:.45}
  }} as unknown as SimWorlds
  const cancelled=new AbortController()
  const old=liveServo(sim,'agent',settings)
  await old.next(frame(0),0,0,command,cancelled.signal)
  cancelled.abort(Error('换令'))
  const controller=new AbortController()
  await expect(old.next(frame(1),1,0,command,controller.signal)).rejects.toThrow('换令')
  const next=liveServo(sim,'agent',{...settings,query:'白色花盆'})
  for(let i=0;i<4;i++){
    const row=await next.next(frame(i+2),i,0,command,controller.signal)
    if(i<3)expect(row.command).toEqual(hold)
    else expect(row.command).toEqual({...hold,yaw:-.25})
  }
})

test('慢模型按取景间隔关联，过期帧只能用于身份核对，不得沿用速度',()=>{
  const gate=new ObjectGate()
  const raw=(i:number,ms:number)=>({...hit(i),simTime:.02*i,sampleStartMs:ms,sampleEndMs:ms+450})
  const first=raw(0,0)
  expect(gate.step(first,true,450,0)).toMatchObject({gate:'confirm',x:null})
  expect(gate.step(first,false,830,.1)).toMatchObject({gate:'expired',locked:false,x:null})
  const second=raw(3,500)
  expect(gate.step(second,true,960,.12)).toMatchObject({gate:'locked',x:0})
  expect(gate.step(second,false,1300,.3)).toMatchObject({gate:'expired',locked:false,x:null})
  const gap=raw(20,1500)
  expect(gate.step(gap,true,1960,.52)).toMatchObject({gate:'confirm',x:null})
  expect(()=>gate.step(gap,true,1970,.54)).toThrow('POLICY_VISUAL_FRAME_MISMATCH')
})

test('上个控制周期提示可能越过 800ms 时提前保持，短周期不能让同一旧图恢复',()=>{
  const gate=new ObjectGate()
  const raw=(i:number,ms:number)=>({...hit(i),simTime:.02*i,sampleStartMs:ms,sampleEndMs:ms+20})
  gate.step(raw(0,0),true,30,0)
  const tracked=raw(2,90)
  expect(gate.step(tracked,true,120,.04)).toMatchObject({locked:true,x:0})
  expect(gate.step(tracked,false,775,.1)).toMatchObject({locked:true,submitReserveMs:100})
  expect(gate.step(tracked,false,835,.12)).toMatchObject({gate:'expiring',locked:false,x:null,submitReserveMs:60})
  expect(gate.step(tracked,false,839,.14)).toMatchObject({gate:'expiring',locked:false,x:null})
  expect(gate.step(raw(7,810),true,852,.16)).toMatchObject({gate:'locked',locked:true,x:0})
  expect(gate.step(raw(7,810),false,1610,.18)).toMatchObject({gate:'expired',locked:false,x:null})
})
