import { expect, test } from 'bun:test'
import type { Frame } from '../../lyapunov-contracts/src/types.ts'
import { canvasPose, canvasSchedule } from '../src/execution.ts'
import { liveServo } from '../src/live-servo.ts'
import type { SimWorlds } from '../../sim-contract/src/index.ts'

const move = { seconds: 0.03, vx: 0.2, vy: 0, yaw: 0 }
test('连续段按累计时间分配物理周期，不逐段上取整', () => {
  const schedule = canvasSchedule({ segments: [move, move], wam: { source: 'builtin' } }, 0.06, 0.02)
  expect(schedule.cycles).toBe(3)
  expect(schedule.segments.map(segment => segment.end)).toEqual([2, 3])
  const sample = { command: move, dt: 0.02, elapsed: 0, position: [1, 0, 0.8] as [number, number, number], yaw: 0, tilt: 0, segment: 0 }
  expect(schedule.supervisor.step(sample).prediction?.x).toBeCloseTo(1.1)
  expect(schedule.supervisor.step({ ...sample, elapsed: 0.02, tilt: 0.81 }).stopReason).toBeTruthy()
})
test('拒绝无效控制量、空序列与不一致的时间', () => {
  for (const patch of [{ seconds: NaN }, { vx: Infinity }, { vy: -2 }, { yaw: NaN }]) {
    expect(() => canvasSchedule({ segments: [{ ...move, ...patch }] }, 0.03, 0.02)).toThrow('POLICY_COMMAND_INVALID')
  }
  expect(() => canvasSchedule({ segments: [] }, 0.03, 0.02)).toThrow('POLICY_SEQUENCE_INVALID')
  expect(() => canvasSchedule({ segments: [move] }, 0.04, 0.02)).toThrow('POLICY_SEQUENCE_DURATION_MISMATCH')
})
test('按实体读根高度，xyzw 区分倾倒与转向，缺失或非有限的状态拒绝', () => {
  function pose(quaternion: number[]) {
    return canvasPose({ stepIndex: 0, simTime: 0, entities: [
      { entityId: 'other' }, { entityId: 'g1', transform: { position: [0, 0, 0.79], quaternion } },
    ] } as unknown as Frame, 'g1')
  }
  const h = Math.SQRT1_2
  const turn = pose([0, 0, h, h])
  expect(turn.position[2]).toBe(0.79)
  expect(turn.yaw).toBeCloseTo(Math.PI / 2)
  expect(turn.tilt).toBe(0)
  expect(pose([h, 0, 0, h]).tilt).toBeCloseTo(Math.PI / 2)
  for (const q of [[], [0, 0, 0, 0], [NaN, 0, 0, 1]]) expect(() => pose(q)).toThrow('POLICY_POSE_INVALID')
})

const live = { camera:'@body', color:'red' as const, interval:2, targetArea:0.15 }
function frame(cycle:number) {
  return { worldId:'w', generation:4, sceneRevision:9, stepIndex:10*cycle } as Frame
}
test('视觉指令在第一次取图前拒绝无效配置与缺失机位服务', () => {
  for(const patch of [{camera:''},{targetArea:NaN},{interval:2.5},{color:'infrared'},{interval:1},{interval:26},{extra:1}]){
    expect(()=>canvasSchedule({segments:[move],live:{...live,...patch} as typeof live},.03,.02))
      .toThrow('POLICY_VISUAL_CONFIG_INVALID')
  }
  expect(()=>liveServo({} as SimWorlds,'g1',live)).toThrow('POLICY_VISUAL_UNAVAILABLE')
})

test('视觉转向以图像为准，航向反馈不额外叠加，WAM 预测使用实际限幅',()=>{
  const supervisor=canvasSchedule({
    live, segments:[move], supervisor:{source:'builtin',preset:'feedback',focus:''}, wam:{source:'builtin'},
  }, .03, .02).supervisor
  const sample = { command:{...move,vx:0,yaw:.25}, dt:.02, elapsed:0,
    position:[0,0,.8] as [number,number,number], yaw:0, tilt:0, segment:0,visualYawLimit:.25 }
  supervisor.step(sample)
  const turn=supervisor.step({...sample,yaw:-.1,elapsed:.02})
  expect(turn.command.yaw).toBeCloseTo(.25)
  expect(turn.command.vx).toBe(0)
  expect(turn.prediction?.yaw).toBeCloseTo(-.1+.5*.25)
  const stand=supervisor.step({...sample,command:{...sample.command,yaw:0},elapsed:.04})
  expect(stand.command.yaw).toBe(0)
  expect(()=>supervisor.step({...sample,elapsed:.06,visualYawLimit:Number.NaN})).toThrow('POLICY_VISUAL_YAW_LIMIT_INVALID')
})

test('视觉每两拍更新，失联停稳、重捕两帧、到达后锁段，非采样周期也产生控制命令', async()=>{
  const readings = [[-.6,.02],[null,0],[0,.03],[0,.04],[0,.20],[0,.04]]
  let calls=0
  const sim={trackColor:async(worldId:string,o:unknown)=>{
    expect(worldId).toBe('w')
    expect(o).toEqual({entityId:'g1',expectedGeneration:4,camera:'@body',color:'red'})
    const [x,area]=readings[calls]!
    return {...frame(calls++*2),x,area}
  }} as unknown as SimWorlds
  const controller=liveServo(sim,'g1',live)
  const sample=[]
  for(let i=0;i<12;i++)sample.push(await controller.next(frame(i),i,0,move,new AbortController().signal))
  expect(sample.map(s=>s.visual.skill)).toEqual(['align','align','lost','lost','confirm','confirm','follow','follow','arrived','arrived','arrived','arrived'])
  expect(sample[0]!.command.yaw).toBeGreaterThan(0)
  expect(sample[0]!.command.vx).toBe(0)
  expect(sample[6]!.command.vx).toBeGreaterThan(0)
  for(const i of [2,3,4,5,8,9,10,11])expect(sample[i]!.command).toEqual({...move,vx:0})
  expect(sample.every((s,i)=>s.visual.sampled===(i%2===0)&&s.visual.stepIndex===Math.floor(i/2)*20)).toBe(true)
  expect(controller.metrics()).toEqual({visualSamples:6,visualHolds:4,visualArrivals:4})
})

test('陈旧图、串世界、非有限读数和取图期间取消，均不得产生动作',async()=>{
  for(const patch of [{stepIndex:10},{worldId:'other'},{generation:3},{sceneRevision:10},{area:0},{x:null},{x:Infinity},{x:1.1},{area:-1}]){
    const sim={trackColor:async()=>({...frame(0),x:0,area:.1,...patch})} as unknown as SimWorlds
    const tracker=liveServo(sim,'g1',live)
    await expect(tracker.next(frame(0),0,0,move,new AbortController().signal)).rejects.toThrow('POLICY_VISUAL_')
    expect(tracker.metrics().visualSamples).toBe(0)
  }
  const stop=new AbortController()
  const sim={trackColor:async()=>{stop.abort(Error('cancelled'));return {...frame(0),x:0,area:.02}}} as unknown as SimWorlds
  await expect(liveServo(sim,'g1',live).next(frame(0),0,0,move,stop.signal)).rejects.toThrow('cancelled')
  const slow={trackColor:()=>new Promise(()=>{})} as unknown as SimWorlds
  const tracker=liveServo(slow,'g1',live),cancel=new AbortController()
  const pending=tracker.next(frame(0),0,0,move,cancel.signal)
  cancel.abort(Error('interrupted'))
  await expect(pending).rejects.toThrow('interrupted')
  expect(tracker.metrics().visualSamples).toBe(0)
})
