import type { CanvasBuild, CanvasConfig, CanvasLane, CanvasRobot, CanvasSupervisor, ControlCanvas } from '../../robot-workflows/src/control-canvas.ts'
import type { ControlIdentity, ControlProfile, ControlTarget, DirectStatus } from '../../robot-workflows/src/direct-program.ts'
import { liveConfig } from './control-canvas-document.ts'
import { compileProgram } from '../../robot-workflows/src/direct-program.ts'
import { compileCanvas } from '../../robot-workflows/src/canvas-compiler.ts'
import { validateSupervisor } from '../../robot-workflows/src/canvas-supervisor.ts'
import { policyAppliedBinding, type PolicyPanelPorts } from './policy-panel-action.ts'
import type { VisionSelection } from './vla-library-panel.tsx'

export interface Instance extends CanvasRobot {
  policy?: ControlIdentity
  adapterId?: string
  vision?: VisionSelection
}
export type Binding = { target: ControlTarget; profile: ControlProfile; instance: Instance }
export interface ControlCanvasPorts extends PolicyPanelPorts {
  read(target: ControlTarget): Promise<{control: DirectStatus | null}>
  onActivated(result: any): void
}
export function isG1(robot?: Instance) {
  return Boolean(robot && (robot.robot === 'unitree_g1' || robot.adapterId?.startsWith('unitree-g1-')))
}
export function supervise(config?: CanvasConfig):CanvasSupervisor|undefined {
  if(!config || config.source==='session')return
  const source=config.source??'builtin'
  if(source!=='builtin'&&source!=='custom'&&source!=='github')throw Error('请为 S2 选择可用的决策方式。')
  return {source,preset:config.preset,settings:config.settings,focus:config.focus??''}
}
function wam(config?:CanvasConfig):ControlProfile['wam']{
  if(!config)return
  const source=config.source??'builtin'
  if(source!=='builtin'&&source!=='custom')throw Error('WAM 仅支持内置或自定义预测。')
  return {source,preset:config.preset,settings:config.settings}
}

function checkedTracking(lane:CanvasLane) {
  const value = lane.s2?.config.live
  if (value === undefined) return
  const parsed = liveConfig.safeParse(value)
  if (!parsed.success) throw Error('请检查 S1 视觉跟随的目标、机位、颜色、目标面积比和采样间隔。')
  if (!lane.policy || lane.vla && lane.vla.config.source !== 'session') throw Error('S1 视觉跟随要求 G1 行走策略，不能接入独立 VLA 权重。')
  const steps = compileProgram(lane.program, {
    joints: [], home: [], gripper: false, profile: {
      planner: 'local', policy: { provider: 'preview', modelId: lane.policy.id, revision: '' },
    },
  })
  if (!steps.length || steps.some(s => s.op !== 'policy')) throw Error('S1 视觉跟随仅支持行走策略窗口。')
  return parsed.data
}

/** 静态编译不读文件、不开世界，也不提交操作。 */
export function inspectCanvas(canvas:ControlCanvas):CanvasBuild {
  const result=compileCanvas(canvas)
  for(const lane of result.lanes){
    try {
      checkedTracking(lane)
      const s2=supervise(lane.s2?.config),predictor=wam(lane.wam?.config)
      validateSupervisor(s2,predictor)
      if(predictor && (!lane.policy || !/\bpolicy\s*\(/.test(lane.program)))throw Error('WAM 需要接入由 S2 调用的行走策略。')
      if(lane.vla?.config.source==='session' && /\bvla\s*\(/.test(lane.program))
        throw Error('vla() 只执行已绑定的 VLA 权重。会话视觉模型通过目标逐步决策。')
    }catch(e){
      result.issues.push({code:'INVALID_MODEL',message:e instanceof Error ? e.message :String(e),nodeId:lane.wam?.id??lane.s2?.id})
    }
  }
  return result
}
export function laneRobot(lane:CanvasLane,robots:Instance[],currentId:string|undefined) {
  const explicit=lane.robot.config.entityId
  const r=robots.find(x=>x.entityId===(explicit||currentId))
  if(!r)throw Error('请选择场景中真实存在的机器人。')
  if(lane.robot.config.robot==='unitree_g1'&&!isG1(r))throw Error('此模板需要 Unitree G1，请绑定场景中的 G1。')
  return r
}

export async function policyFor(ports: PolicyPanelPorts, instance: Instance):Promise<ControlIdentity> {
  if(instance.policy)return instance.policy
  const adapter=instance.adapterId
  if(!adapter)throw Error('该实例没有动作映射。请先打开 Policy 页准备匹配的权重。')
  const sources=await ports.command('policy_download_sources',{})
  const matches=sources.models?.filter((s:{adapterId:string})=>s.adapterId===adapter)
  if(matches?.length!==1||!matches[0].identity)throw Error('找不到唯一的策略来源。请在 Policy 页选择并应用策略。')
  return matches[0].identity
}

/** 必须单独确认重建世界。仅检查或拖动节点时不会触发。 */
export async function prepareG1(ports:ControlCanvasPorts,instance:Instance,target:ControlTarget) {
  if(!isG1(instance)||target.entityId!==instance.entityId)throw Error('需要先绑定 G1。')
  const identity=await policyFor(ports,instance)
  if(ports.current?.()===false)throw Error('场景已变化，请重新检查。')
  const input={kind:'policy',...target,identity}
  const state=await ports.command('policy_load_state',input)
  if(ports.current?.()===false)throw Error('场景已变化，请重新检查。')
  if(state.ready)return 'ready'
  if(!state.applyEligible)throw Error('无法建立 G1 控制世界。'+(state.missing?.[0]?.detail??state.missing?.[0]?.code??'请先在策略页完成准备。'))
  const result=await ports.command('policy_activate',input)
  if(ports.current?.()===false)throw Error('场景已变化，请重新检查。')
  if(!policyAppliedBinding(result,input))throw Error(result?.message??result?.code??'策略绑定未确认。请检查机器人和物理引擎。')
  ports.onActivated(result)
  return 'rebuilt'
}

export async function bindLane(lane:CanvasLane,instance:Instance,world:ControlTarget,ports:PolicyPanelPorts): Promise<Binding> {
  const target={...world,entityId:instance.entityId}
  const live=checkedTracking(lane)
  if(live&&!isG1(instance))throw Error('S1 视觉跟随仅支持 G1。')
  const policy=lane.policy ? await policyFor(ports,instance) : undefined
  const vla = lane.vla?.config
  const camera=vla?.source==='session'?(vla.camera?.trim()||'free'):undefined
  const linked = instance.vision
  const vision = camera ? {camera} : undefined
  const vlaIdentity= vla && !camera && linked && 'identity' in linked ? linked.identity : undefined
  if(vla&&!vision&&!vlaIdentity)throw Error('请在 VLA 页面检查该实例并绑定视觉动作权重，或选择会话视觉模型。')
  const session = lane.s2?.config.source==='session'||Boolean(vision)
  // 行走策略在同一个策略进程里执行连续窗口。会话模型仅负责高层决策。
  const feedback = lane.s2?.config.source === 'session' || (!lane.s2 && lane.s1.length > 0)
  const supervisor = feedback && policy && isG1(instance)
    ? { source: 'builtin' as const, preset: 'feedback' as const, focus: lane.s2?.config.focus ?? '' }
    : supervise(lane.s2?.config)
  const predictor=wam(lane.wam?.config)
  if((predictor||supervisor?.source==='custom'||supervisor?.source==='github')&&(!policy || !isG1(instance)))
    throw Error('当前反馈控制与短时预测要求 G1 及其行走策略。')
  const profile:ControlProfile={
    planner:session?'session':'local',program:lane.program,
    ...(live?{live}:{}),...(policy?{policy}:{}),...(vision?{vision}:{}),...(vlaIdentity?{vla:vlaIdentity}:{}),
    ...(isG1(instance)&&policy&&supervisor?{supervisor}:{}),...(predictor?{wam:predictor}:{}),
  }
  if(ports.current?.()===false)throw Error('机器人已变化。')
  if(vision)await ports.command('robot_direct',{action:'vision',...target,profile})
  if(ports.current?.()===false)throw Error('机器人已变化。')
  return {instance,target,profile}
}
