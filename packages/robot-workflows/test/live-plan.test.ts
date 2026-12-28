import { expect, test } from 'bun:test'
import { LivePlan } from '../src/live-plan.ts'

const forward = { seconds: 2, vx: 0.2, vy: 0, yaw: 0 }
const stop = { ...forward, vx: 0 }
function stream() {
  const plan = new LivePlan()
  let cycle = 0
  return (mode: 'track'|'align'|'hold'|'arrived', sampled = true, segment = 0, requested = forward) =>
    plan.next({ cycle:cycle++, segment, requested, command:mode === 'align' ? {...stop,yaw:0.21} : forward, mode, sampled })
}

test('视觉改编动作的顺序，丢失立即停，缓存帧不能充当新确认', () => {
  const next = stream()
  expect(next('align')).toMatchObject({skill:'align',revision:1,command:{vx:0,yaw:0.21}})
  expect(next('track')).toMatchObject({skill:'follow',revision:2})
  expect(next('hold')).toMatchObject({skill:'lost',revision:3,command:stop})
  expect(next('track',false)).toMatchObject({skill:'lost',revision:3,command:stop})
  expect(next('track')).toMatchObject({skill:'confirm',revision:4,command:stop})
  expect(next('track',false)).toMatchObject({skill:'confirm',revision:4,command:stop})
  expect(next('track')).toMatchObject({skill:'follow',revision:5,command:forward})
  expect(next('arrived')).toMatchObject({skill:'arrived',revision:6,command:stop})
  expect(next('track')).toMatchObject({skill:'arrived',revision:6,command:stop})
  expect(next('track',true,1,stop)).toMatchObject({skill:'stand',revision:7,command:stop})
})

test('实例间不共享丢失状态，拒绝非连续控制周期', () => {
  const a = stream(), b = stream()
  a('hold')
  expect(b('track').skill).toBe('follow')
  expect(a('track').skill).toBe('confirm')
  expect(()=>new LivePlan().next({cycle:2,segment:0,requested:forward,command:forward,mode:'track',sampled:true})).toThrow('LIVE_PLAN_SEQUENCE')
})

test('S1 已独立完成多帧关联时可恢复，单帧颜色重捕仍需确认',()=>{
  for (const objectLock of [undefined,'locked'] as const) {
    const plan=new LivePlan()
    plan.next({cycle:0,segment:0,requested:forward,command:stop,mode:'hold',visible:false,sampled:true})
    const value=plan.next({cycle:1,segment:0,requested:forward,command:forward,mode:'track',visible:true,sampled:true,objectLock})
    expect(value.command).toEqual(objectLock ? forward : stop)
  }
})
