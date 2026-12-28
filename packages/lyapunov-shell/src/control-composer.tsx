import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CanvasConfig, CanvasKind, CanvasLane, CanvasNode, CanvasTranslate, ControlCanvas } from '../../robot-workflows/src/control-canvas.ts'
import { projectSkillPlan } from '../../robot-workflows/src/live-skills.ts'
import type { ControlProfile, ControlIdentity, ControlTarget, DirectStatus } from '../../robot-workflows/src/direct-program.ts'
import { G1_TEMPLATES, g1Canvas } from '../../robot-workflows/src/g1-templates.ts'
import { canConnect, newCanvasNode } from '../../robot-workflows/src/canvas-compiler.ts'
import { editorId, insertSkill, newSkill, skillPresets, swapSkills } from './control-canvas-skills.ts'
import { ControlCanvasStage } from './control-canvas-stage.tsx'
import { ControlCanvasShelf } from './control-canvas-shelf.tsx'
import { ControlCanvasInspector } from './control-canvas-inspector.tsx'
import { liveQuery, parseCanvasDocument, serializeCanvasDocument, useCanvasDocument } from './control-canvas-document.ts'
import { bindLane, inspectCanvas, isG1, laneRobot, prepareG1, type ControlCanvasPorts, type Instance } from './control-canvas-runtime.ts'
import { composerStyle } from './control-composer-style.ts'
import { appendEvents, ControlMission, initialMission, missionBudget, type EventFeed, type MissionDraft } from './control-mission.tsx'
import { stopIntent } from '../../robot-workflows/src/direct-program.ts'

export type LayerPage = 'mission'|'canvas'|'s2'|'s1'|'s0'|'wam'
type Props = ControlCanvasPorts & {
  downloadRegion?:'zh_CN'|'en_US'
  scope:string
  mode?:LayerPage
  target?:ControlTarget
  selected?:string
  robots:Instance[]
  manual:boolean
  readOnly:boolean
  tr:CanvasTranslate
  onView?:(entityId:string)=>void
  onOpen:(page:'vla'|'policy'|'canvas'|'mission'|'root')=>void
}
const isActive=(s?:DirectStatus)=>s?.phase==='running'||s?.phase==='stopping'
const matchesTarget=(s:DirectStatus,t:ControlTarget)=>s.sceneId===t.sceneId&&s.worldId===t.worldId&&
  s.entityId===t.entityId&&s.expectedGeneration===t.expectedGeneration&&s.expectedRevision===t.expectedRevision
const nodeTitle=(kind:CanvasKind,tr:CanvasTranslate)=>({
  s2:tr('S2 · 决策','S2 · Planning'),wam:tr('WAM · 动作预测','WAM · Prediction'),
  s1:tr('S1 · 技能编排','S1 · Skill sequence'),
  s0:tr('S0 · 连续控制','S0 · Control'),policy:'Policy',vla:'VLA',robot:tr('机器人','Robot')
})[kind]
function initialRobot(robot:Instance|undefined,tr:CanvasTranslate):ControlCanvas{
  if(!robot)return {version:1,name:tr('新画布','New canvas'),nodes:[],edges:[]}
  if(isG1(robot))return g1Canvas('g1-stand',robot.entityId)
  return {version:1,name:tr('关节控制','Joint control'),nodes:[
    {id:'s2',kind:'s2',label:tr('内置指令','Built-in'),x:32,y:156,config:{source:'builtin',preset:'feedback'}},
    {id:'s0',kind:'s0',label:tr('回到起点','Return home'),x:300,y:156,config:{program:'home()'}},
    {id:'robot',kind:'robot',label:robot.name,x:568,y:156,config:{entityId:robot.entityId,robot:robot.robot}},
  ],edges:[{id:'s2-s0',from:'s2',to:'s0'},{id:'s0-robot',from:'s0',to:'robot'}]}
}
/** 新节点靠近落点排开。保留原有布局和用户手动拖动的位置。 */
export function placeNewNode(canvas:ControlCanvas,node:CanvasNode):CanvasNode{
  const dx=232,dy=134
  const open=(x:number,y:number)=>canvas.nodes.every(n=>Math.abs(n.x-x)>=206||Math.abs(n.y-y)>=118)
  if(open(node.x,node.y))return node
  const side=node.kind==='robot'?1:-1
  for(let r=1;r<=canvas.nodes.length+1;r++){
    for(const [a,b] of [[side*r,0],[0,r],[0,-r],[-side*r,0],[side*r,-r],[side*r,r]] as const){
      const x=node.x+a*dx,y=node.y+b*dy
      if(Math.abs(x)<100000&&Math.abs(y)<100000&&open(x,y))return {...node,x,y}
    }
  }
  return node
}

/** 从机器人反向分层，每列按相连目标的纵坐标排列。接线和动作顺序不变。 */
export function arrangeCanvas(canvas:ControlCanvas):ControlCanvas{
  const columns=new Map<string,number>(),ys=new Map<string,number>()
  const targets=(id:string)=>canvas.edges.filter(e=>e.from===id).map(e=>e.to)
  const depth=(id:string,path=new Set<string>()):number=>{
    if(path.has(id))return 0
    const value=columns.get(id)
    if(value!==undefined)return value
    const seen=new Set(path).add(id)
    const d=Math.max(0,...targets(id).map(t=>depth(t,seen)+1))
    columns.set(id,d)
    return d
  }
  const max=Math.max(0,...canvas.nodes.map(n=>depth(n.id)))
  for(let col=0;col<=max;col++){
    const order=(n:CanvasNode)=>{
      const links=targets(n.id)
      return links.length?links.reduce((s,t)=>s+(ys.get(t)??0),0)/links.length:n.y
    }
    const group=canvas.nodes.filter(n=>columns.get(n.id)===col).sort((a,b)=>order(a)-order(b)||a.y-b.y)
    group.forEach((n,i)=>ys.set(n.id,Math.round((i-(group.length-1)/2)*144)))
  }
  const offset=48-Math.min(0,...ys.values())
  return {...canvas,nodes:canvas.nodes.map(n=>({...n,x:48+(max-columns.get(n.id)!)*246,y:offset+ys.get(n.id)!}))}
}

/** 点击或拖到现有节点时，自动排开模板布局。用户拖动过的位置和空白处的落点不变。 */
function placeSkill(canvas:ControlCanvas,node:CanvasNode,tr:CanvasTranslate,preferred?:string,auto=false):ControlCanvas{
  const next=insertSkill(canvas,node,preferred)
  if(!next.edges.some(e=>e.from===node.id || e.to===node.id))return next
  const template=G1_TEMPLATES.find(t=>t.title===canvas.name||t.titleEn===canvas.name)
  const original=template?.canvas.nodes
  const standard=original&&original.length===canvas.nodes.length&&original.every(n=>canvas.nodes.some(m=>m.id===n.id&&m.x===n.x&&m.y===n.y))
  if(standard)next.name=tr('G1 技能组合','G1 skill sequence')
  if(!auto)return next
  const arranged=arrangeCanvas(canvas)
  return standard||arranged.nodes.every((n,i)=>n.x===canvas.nodes[i]!.x&&n.y===canvas.nodes[i]!.y)
    ? arrangeCanvas(next) : next
}

export function addAndWire(canvas:ControlCanvas,node:CanvasNode,preferred?:string):ControlCanvas {
  if(node.kind==='s1')return insertSkill(canvas,node,preferred)
  const nodes=[...canvas.nodes,node]
  const result={...canvas,nodes,edges:[...canvas.edges]}
  const targets:Partial<Record<CanvasKind,CanvasKind[]>>={wam:['s2'],vla:['s2','s0'],policy:['s0'],s2:['s1','s0'],s1:['s0'],s0:['robot']}
  const candidates=canvas.nodes.slice().sort((a,b)=>Number(b.id===preferred)-Number(a.id===preferred))
  const connect=(a:CanvasNode,b:CanvasNode)=>{
    if(!canConnect(result,a.id,b.id))return false
    result.edges.push({id:'e-'+editorId(),from:a.id,to:b.id})
    return true
  }
  // 拖入另一段 S0 时，优先接在选中的动作之后。仅有一条已接通的
  // 控制链时默认加在末尾。多台机器人没有明确选择时保留未接线节点。
  if(node.kind==='s0'){
    const selected=candidates.find(n=>n.id===preferred)
    const ends=canvas.edges.filter(e=>canvas.nodes.some(n=>n.id===e.to&&n.kind==='robot'))
    const previous=selected?.kind==='s0'?canvas.edges.find(e=>e.from===selected.id):
      selected?.kind==='robot'?ends.find(e=>e.to===selected.id):ends.length===1&&canvas.nodes.filter(n=>n.kind==='robot').length===1?ends[0]:undefined
    if(previous){
      const before=candidates.find(n=>n.id===previous.from),after=candidates.find(n=>n.id===previous.to)
      result.edges=canvas.edges.filter(e=>e!==previous)
      if(before&&after&&connect(before,node)&&connect(node,after))return result
      result.edges=[...canvas.edges]
    }else if(selected?.kind==='s0')connect(selected,node)
  }
  for(const kind of targets[node.kind]??[]){
    const options=candidates.filter(c=>c.kind===kind && (kind!=='s1'||!canvas.edges.some(e=>e.to===c.id)))
    if(options.length===1||(options.length>1&&options[0]?.id===preferred)){
      if(connect(node,options[0]!))break
    }
  }
  for(const kind of ['s1','s2','s0','wam','vla','policy'] as const){
    const loose=candidates.filter(n=>n.kind===kind&&targets[kind]?.includes(node.kind)&&!result.edges.some(e=>e.from===n.id))
    if(loose.length===1)connect(loose[0]!,node)
  }
  return result
}

/** 生成只替换当前 S0。共享决策节点仍要保留其他机器人的重点和上游输入。 */
function isolateDraftGoal(canvas:ControlCanvas,s2:CanvasNode,s0:CanvasNode,tr:CanvasTranslate):ControlCanvas {
  const cleared={...s2,config:{...s2.config,focus:''}}
  if(!s2.config.focus||!canvas.edges.some(edge=>edge.from===s2.id&&edge.to!==s0.id))
    return {...canvas,nodes:canvas.nodes.map(node=>node===s2?cleared:node)}
  const inputs=canvas.edges.filter(edge=>edge.to===s2.id)
  if(canvas.nodes.length>=64||canvas.edges.length+inputs.length>128)
    throw Error(tr('当前 S2 还控制其他机器人。请先腾出空间，或将目标改填在下方。','This S2 is shared. Free a node or move its goal to the priority field.'))
  const local=placeNewNode(canvas,{...cleared,id:'s2-'+editorId()})
  return {...canvas,nodes:[...canvas.nodes,local],edges:[
    ...canvas.edges.map(edge=>edge.from===s2.id&&edge.to===s0.id?{...edge,from:local.id}:edge),
    ...inputs.map(edge=>({...edge,id:'e-'+editorId(),to:local.id})),
  ]}
}

function sendFile(filename:string,text:string){
  const url=URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'}))
  const anchor=document.createElement('a')
  anchor.href=url;anchor.download=filename;anchor.click()
  setTimeout(()=>URL.revokeObjectURL(url),5000)
}

export function ControlComposer(props:Props){
  const {tr,mode,robots,selected,scope,target,onOpen,readOnly}=props
  const primary=robots.find(r=>r.entityId===selected)
  const doc=useCanvasDocument(scope,()=>initialRobot(primary,tr))
  const {canvas}=doc
  const [chosen,pick]=useState<string>()
  const [laneId,pickLane]=useState<string>()
  const [pane,setPane]=useState<'params'|'code'|'run'|undefined>()
  const [shelf,setShelf]=useState(true)
  const [layoutVersion,refit]=useState(0)
  const [focus,setFocus]=useState('')
  const [busy,setBusy]=useState('')
  const [failure,setFailure]=useState('')
  const [message,inform]=useState('')
  const [state,readback]=useState<DirectStatus>()
  const [feed,showFeed]=useState<EventFeed>()
  const [task,setTask]=useState<{key:string;draft:MissionDraft}>()
  const [watch,watchTarget]=useState<ControlTarget>()
  // 同一会话、目标和完整配置才可复用控制器。进程有效性与动作权限仍由执行端核对。
  const prepared=useRef<{key:string;controller:DirectStatus}|undefined>(undefined)
  const [minimized,collapse]=useState(false)
  const lastPage=useRef<LayerPage>('canvas')
  if(mode)lastPage.current=mode
  const [importOpen,setImportOpen]=useState(false)
  const [unbound,editLoose]=useState<CanvasNode>()
  const holder=useRef<HTMLDivElement>(null)
  const latest=useRef(props);latest.current=props
  const runRef=useRef<DirectStatus|undefined>(undefined)
  const ticket=useRef(0)
  const key=JSON.stringify([scope,target?.sceneId,target?.worldId,target?.expectedGeneration,target?.expectedRevision])
  const bindingRef=useRef(key);bindingRef.current=key
  const analysis=useMemo(()=>inspectCanvas(canvas),[canvas])
  const lane=analysis.lanes.find(l=>l.robot.id===laneId)??analysis.lanes[0]
  const robot=robots.find(n=>n.entityId===(lane?.robot.config.entityId||selected))
  const taskKey=JSON.stringify([scope,lane?.robot.id,robot?.entityId])
  const taskDraft=task?.key===taskKey?task.draft:initialMission()
  const editTask=(change:Partial<MissionDraft>)=>setTask(old=>({
    key:taskKey,draft:{...(old?.key===taskKey?old.draft:initialMission()),...change},
  }))
  const s2Focus=lane?.s2?.config.focus?.trim()
  const draftGoal=focus.trim()||s2Focus||''
  const hasSkills=Boolean(lane?.s1.length)
  const live=lane?.s2?.config.live
  const canPlan=lane?.s2?.config.source==='session'&&isG1(robot)&&lane.policy&&lane.s0.length===1
    &&(!lane.vla||lane.vla.config.source==='session')
  const canDraft=canPlan&&!hasSkills
  // 选择的机器人和策略可能在同一个世界代次中变化。返回原目标也不能接收旧请求。
  const draftVersion=useMemo(()=>Symbol(),[canvas,lane,mode,focus,selected,readOnly,props.manual,target?.sceneId,
    target?.entityId,robot?.entityId,robot?.robot,robot?.adapterId,robot?.policy?.provider,robot?.policy?.modelId,robot?.policy?.revision])
  const latestDraft=useRef(draftVersion);latestDraft.current=draftVersion
  const available=Boolean(mode&&mode!=='canvas'&&mode!=='mission')
  // 共享 S2 为当前机器人生成独立草稿后，分层编辑仍要指向这条链。
  const layer=mode==='s2'?lane?.s2:mode==='s1'?lane?.s1.find(n=>n.id===chosen)??lane?.s1[0]:mode==='s0'?lane?.s0[0]:mode==='wam'?lane?.wam:undefined
  const section=available ? mode==='s1' && lane ? layer : layer??canvas.nodes.find(n=>n.kind===mode&&n.id===chosen)??canvas.nodes.find(n=>n.kind===mode) : undefined
  const node=available?section??(unbound?.kind===mode?unbound:undefined):canvas.nodes.find(n=>n.id===chosen)
  const active=Boolean(isActive(state))
  const restricted=readOnly||Boolean(busy)||active
  const narrow=()=>Boolean(holder.current && holder.current.clientWidth<791)
  const fresh=useCallback((s?:DirectStatus)=>{
    runRef.current=s
    readback(s)
    showFeed(old=>appendEvents(old,s))
  },[])
  useEffect(()=>{
    pick(undefined);pickLane(undefined);editLoose(undefined);setTask(undefined)
    setFocus('');setFailure('');inform('');setImportOpen(false);collapse(false)
  },[scope])
  useEffect(()=>{
    setFailure('');inform('');collapse(false)
    if(mode&&mode!=='canvas'&&mode!=='mission'){
      const existing=section
      if(!existing) editLoose(mode==='s1'?newSkill('stand',35,30,tr):newCanvasNode(mode,35,30))
      pick(existing?.id);setPane('params')
    }else if(mode==='canvas'){
      if(narrow())setShelf(false)
      if(!chosen && !narrow())setPane('code')
    }
  },[mode,scope])
  useEffect(()=>{
    const epoch=++ticket.current
    prepared.current=undefined
    setBusy('');fresh();watchTarget(undefined)
    return ()=>{
      if(epoch<=ticket.current)ticket.current++
      const running=runRef.current
      if(isActive(running)&&running) {
        const {sceneId,entityId,worldId,expectedRevision,expectedGeneration,controlId}=running
        void props.command('robot_direct',{action:'stop',sceneId,entityId,worldId,expectedRevision,expectedGeneration,controlId}).catch(()=>{})
      }
      runRef.current=undefined
    }
  },[key])
  useEffect(()=>{
    if(!watch||!active)return
    let mounted=true,timeout:ReturnType<typeof setTimeout>|undefined
    const poll=async()=>{
      const existing=runRef.current
      if(!existing)return
      try{
        const res=await latest.current.read(watch)
        if(!mounted||runRef.current!==existing)return
        if(!res.control||res.control.controlId!==existing.controlId||!matchesTarget(res.control,watch)){
          prepared.current=undefined
          fresh();setFailure(tr('控制绑定已变化，请重新检查。','The control binding changed.'));return
        }
        fresh(res.control)
        if(!isActive(res.control))return
      }catch(e){if(mounted)setFailure(String(e))}
      finally{if(mounted&&isActive(runRef.current))timeout=setTimeout(poll,240)}
    }
    timeout=setTimeout(poll,130)
    return ()=>{mounted=false;clearTimeout(timeout)}
  },[watch,active,fresh])
  const action=async(label:string,task:(current:()=>boolean)=>Promise<void>)=>{
    if((busy&&label!=='stop')||(readOnly&&label!=='stop'))return
    const n=++ticket.current
    const pending=()=>n===ticket.current&&bindingRef.current===key
    const current=()=>pending()&&(!(label.startsWith('draft')||label==='mission')||draftVersion===latestDraft.current)
    setBusy(label);setFailure('');inform('')
    try{await task(current)}catch(e){if(current())setFailure(e instanceof Error?e.message:String(e))}
    finally{if(pending())setBusy('')}
  }
  const ports=(current:()=>boolean)=>({...props,current})
  function selectedTarget(l:CanvasLane) {
    if(!target)throw Error(tr('请先启动并同步物理世界。','Start and synchronize the physical world.'))
    const instance=laneRobot(l,robots,selected)
    return {instance,t:{...target,entityId:instance.entityId}}
  }
  const prepare=()=>void action('prepare',async current=>{
    if(!lane)return
    const {instance,t}=selectedTarget(lane)
    const result=await prepareG1(ports(current),instance,t)
    if(current())inform(result==='ready'?tr('已匹配，可执行。','Ready to run.'):tr('世界已重建，请确认执行。','World rebuilt. Confirm to run.'))
  })
  type Current = () => boolean
  async function loadAndRun(t:ControlTarget, profile:ControlProfile, current:Current, goal?:string, accepted?:()=>void) {
    if(!current())return
    const key=JSON.stringify([scope,t,profile])
    const previous=prepared.current
    prepared.current=undefined
    const reusable=goal!==undefined && !!profile.policy && !!previous && previous.key===key &&
      state && state.controlId===previous.controller.controlId &&
      (state.phase==='loaded'||state.phase==='completed'||state.phase==='stopped')
    const loaded=reusable?previous.controller:await props.command('robot_direct',{action:'load',...t,profile}) as DirectStatus
    if(!current())return
    if(loaded?.phase!=='loaded'||!loaded.controlId||!matchesTarget(loaded,t))throw Error('DIRECT_LOAD_UNCONFIRMED')
    if(goal===undefined){
      prepared.current={key,controller:loaded}
      watchTarget(t);fresh(loaded);setPane('run')
      if(narrow())setShelf(false)
      inform(tr('已检查绑定，未执行动作。','Checked without motion.'))
      return
    }
    const started=await props.command('robot_direct',{action:'start',...t,controlId:loaded.controlId,focus:goal}) as DirectStatus
    if(!current()||started?.controlId!==loaded.controlId||!matchesTarget(started,t)){
      void props.command('robot_direct',{action:'stop',...t,controlId:loaded.controlId}).catch(()=>{})
      if(current())throw Error('DIRECT_START_UNCONFIRMED')
      return
    }
    accepted?.()
    if(profile.policy)prepared.current={key,controller:loaded}
    fresh(started);watchTarget(t);setPane('run');setFocus('')
    if(narrow())setShelf(false)
  }

  const draft=(kind:'draft'|'draft-plan'|'draft-run')=>void action(kind,async current=>{
    const skillPlan=kind!=='draft'
    if(!(skillPlan?canPlan:canDraft)||!lane?.s2||!draftGoal||stopIntent(draftGoal)||active||!props.manual||analysis.issues.length)return
    const {instance,t}=selectedTarget(lane)
    const s0=lane.s0[0]!
    const {profile}=await bindLane(lane,instance,t,ports(current))
    if(!current())return
    const reply=await props.command('robot_direct',{action:'draft',...t,profile,focus:draftGoal}) as Pick<DirectStatus,'lastProgram'|'step'|'route'>|null
    if(!current())return
    const program=reply?.lastProgram
    if(!reply||typeof program!=='string'||!program.trim()||!program.trim().split(/\r?\n/).every(line=>/^\s*policy\s*\(/.test(line))
        ||typeof reply.route!=='string'||!reply.route.trim())
      throw Error(tr('未收到有效的行走程序。请检查会话模型后重试。','No valid walking program. Check the session model and retry.'))
    let next:ControlCanvas
    if(skillPlan){
      next=projectSkillPlan(canvas,lane.robot.id,program)
      // 只翻译新生成的技能名称，保留手写的标签及其他机器人的名称。
      const names:Record<string,string>={'站稳':'Stand still','前进':'Walk forward','后退':'Step back','左移':'Step left','右移':'Step right','左转':'Turn left','右转':'Turn right'}
      next={...next,nodes:next.nodes.map(n=>n.kind==='s1'&&!canvas.nodes.some(old=>old.id===n.id)&&names[n.label]
        ? {...n,label:tr(n.label,names[n.label]!)} : n)}
      // 模板或已经整理过的单链沿用从左到右的布局。手动坐标和其他机器人不动。
      if(analysis.lanes.length===1){
        const source=G1_TEMPLATES.find(t=>t.title===canvas.name||t.titleEn===canvas.name)?.canvas
        const normal=source?.nodes.length===canvas.nodes.length&&source.nodes.every(n=>canvas.nodes.some(m=>m.id===n.id&&m.x===n.x&&m.y===n.y))
        if(normal)next.name=tr('G1 技能组合','G1 skill sequence')
        if(normal||arrangeCanvas(canvas).nodes.every((n,i)=>n.x===canvas.nodes[i]!.x&&n.y===canvas.nodes[i]!.y))next=arrangeCanvas(next)
      }
    }
    else{
      const base=isolateDraftGoal(canvas,lane.s2,s0,tr)
      next={...base,nodes:base.nodes.map(n=>n===s0?{...n,config:{program,repeat:1}}:n)}
    }
    const check=inspectCanvas(next)
    const preview=check.lanes.find(l=>l.robot.id===lane.robot.id)
    if(check.issues.length||!preview||preview.steps!==reply.step)
      throw Error(check.issues[0]?.message??tr('程序步数与生成结果不符，请重试。','The program length did not match. Retry.'))
    if(preview.robot.config.entityId!==lane.robot.config.entityId||preview.s2?.config.focus?.trim())
      throw Error('DIRECT_DRAFT_STALE')
    const applyDraft=()=>{
      mutate(next);setFocus('');watchTarget(undefined);pick(preview.s1[0]?.id??s0.id);setPane('code')
      if(narrow())setShelf(false)
    }
    if(kind==='draft-run'){
      const ready={...profile,program:preview.program,
        ...(profile.supervisor?{supervisor:{...profile.supervisor,focus:''}}:{})}
      // 只在当前控制器启动回执有效后提交草稿。晚到结果不发起动作、不覆盖编辑。
      await loadAndRun(t,ready,current,'运行程序',applyDraft)
      return
    }
    applyDraft()
    inform(reply.route+' · '+instance.name+(skillPlan&&preview.s1.length
      ?tr(' 的 S1 编排已更新，尚未执行。',' · S1 sequence updated. No motion.')
      :tr(' 的 S0 草稿已更新，尚未执行。',' · S0 draft updated. No motion.')))
  })
  const run=(execute:boolean,mission?:MissionDraft)=>void action(mission?'mission':execute?'start':'check',async current=>{
    if(!lane||analysis.issues.length)throw Error(tr('先完成接线和参数检查。','Complete wiring and parameters.'))
    const {instance,t}=selectedTarget(lane)
    const budget=mission&&missionBudget(mission)
    const {profile}=await bindLane(lane,instance,t,ports(current))
    if(mission?.source==='session'){
      profile.planner='session'
      if (mission.useCamera && !profile.vision) {
        if (profile.vla) throw Error(tr('独立 VLA 已绑定，请先在画布切换来源。','Switch the bound VLA source on the canvas first.'))
        profile.vision = {camera:'@body'}
      }
      if(budget)profile.mission=budget
    }
    if(mission){
      const goal=mission.goal.trim()
      if(execute&&(!goal||stopIntent(goal)))throw Error('DIRECT_FOCUS_REQUIRED')
      await loadAndRun(t,profile,current,execute?goal:undefined)
      return
    }
    // 临时输入优先，留空时才按原技能执行。跟随参数随同一个 profile 生效。
    const goal=focus.trim()||(!live&&!hasSkills&&profile.planner==='session'?s2Focus:'')||'运行程序'
    await loadAndRun(t,profile,current,execute?goal:undefined)
  })
  const steer=(stop=false)=>void action(stop?'stop':'steer',async current=>{
    if(!watch||!state||(!stop&&state.phase!=='running'))return
    const control=await props.command('robot_direct',{action:stop?'stop':'steer',...watch,controlId:state.controlId,...(!stop?{focus:focus.trim()}:{})})
    if(!current())return
    if(!control||control.controlId!==state.controlId||!matchesTarget(control,watch)){
      prepared.current=undefined
      throw Error(tr('控制绑定已变化，请重新检查。','The control binding changed. Check again.'))
    }
    fresh(control);setFocus('')
  })
  function mutate(next:ControlCanvas) {
    if(restricted)return
    doc.change(next);fresh();setFailure('');inform('')
  }
  function selectLane(id:string,build=analysis){
    if(restricted)return
    const owners=build.lanes.filter(l=>[l.robot,l.s2,l.policy,l.wam,l.vla,...l.s1,...l.s0].some(n=>n?.id===id))
    if(owners.length===1&&owners[0]!.robot.id!==lane?.robot.id){
      pickLane(owners[0]!.robot.id);fresh();inform('');setFailure('');setFocus('')
    }
  }
  function select(id?:string) {
    if(id)selectLane(id)
    pick(id)
    if(id){setPane('params');if(holder.current&&holder.current.clientWidth<1130)setShelf(false)}
    else if(narrow())setPane(undefined)
  }
  function insert(kind:CanvasKind,x?:number,y?:number,config?:CanvasConfig,targetId?:string){
    if(canvas.nodes.length>=64){setFailure(tr('最多 64 个节点','Limit of 64 nodes'));return}
    const at=canvas.nodes.length
    const posX=x??(52+at%3*252),posY=y??(44+Math.floor(at/3)*140)
    // 新建 S0 时不要在已有技能之后隐式添一段前进动作。
    if(kind==='s0'&&!config&&canvas.nodes.some(n=>n.kind==='s1'))config={commands:[{seconds:1,vx:0,vy:0,yaw:0}]}
    const created=kind==='s1'?newSkill(skillPresets.find(p=>p===config?.preset)??'stand',posX,posY,tr):newCanvasNode(kind,posX,posY,config)
    const added=placeNewNode(canvas,created)
    const next=kind==='s1'?placeSkill(canvas,added,tr,targetId??chosen,x===undefined||!!targetId):addAndWire(canvas,added,chosen)
    mutate(next);select(added.id);selectLane(added.id,inspectCanvas(next))
  }
  function template(id:string){
    const g1=isG1(primary)?primary:robots.find(isG1)
    const next=g1Canvas(id,g1?.entityId)
    mutate(next);pickLane(undefined);pick(undefined);setFocus('');setPane(narrow()?undefined:'code')
    if(narrow())setShelf(false)
    if(!g1)setFailure(tr('请在机器人库加入 G1 后绑定到这张画布。','Place and bind a G1 from the robot library.'))
  }
  function changeNode(next:CanvasNode){
    if(!canvas.nodes.some(n=>n.id===next.id)){editLoose(next);return}
    mutate({...canvas,nodes:canvas.nodes.map(n=>n.id===next.id?next:n)})
  }
  const file=useRef<HTMLInputElement>(null)
  async function readFile(f?:File){
    if(!f)return
    if(f.size>262144){setFailure('画布文件过大。');return}
    const version=ticket.current
    try{
      const loaded=parseCanvasDocument(await f.text())
      if(version!==ticket.current)return
      mutate(loaded);pick(undefined);pickLane(undefined);setPane('code');setFocus('')
    }catch(e){if(version===ticket.current)setFailure(String(e))}
  }
  if(!mode&&!active)return null
  const problem=failure||doc.error||state?.lastError
  const visionError=live?.query&&problem?.match(/\bS1_OBJECT_[A-Z_]+\b/)?.[0]
  const error=visionError
    ? tr('请检查本机视觉服务和模型设置后重试。','Check the local vision service and model settings, then retry.')+' '+visionError
    : problem
  const runningLabel=state && ({
    loaded:tr('绑定已检查','Checked'),running:tr('运行中','Running'),stopping:tr('停止中','Stopping'),
    stopped:tr('已停止','Stopped'),failed:tr('执行失败','Failed'),completed:tr('程序结束','Program ended')
  })[state.phase]
  const useSession=lane?.s2?.config.source==='session'||lane?.vla?.config.source==='session'
  const skillIndex=node?.kind==='s1'&&lane?lane.s1.findIndex(n=>n.id===node.id):-1
  const inspect=node?<>
    {lane&&skillIndex>=0&&lane.s1.length>1&&<div className="cc-skill-order">
      <span>{tr('技能顺序','Sequence')} {skillIndex+1}/{lane.s1.length}</span>
      <button type="button" data-testid="canvas-skill-earlier" className="cc-action" disabled={restricted||!skillIndex}
        onClick={()=>mutate(swapSkills(canvas,lane.s1[skillIndex-1]!,node))}>{tr('前移','Earlier')}</button>
      <button type="button" data-testid="canvas-skill-later" className="cc-action" disabled={restricted||skillIndex===lane.s1.length-1}
        onClick={()=>mutate(swapSkills(canvas,node,lane.s1[skillIndex+1]!))}>{tr('后移','Later')}</button>
    </div>}
    <ControlCanvasInspector downloadRegion={props.downloadRegion} key={JSON.stringify([scope,node.id])} node={node} tr={tr} robots={robots}
      onChange={changeNode} onOpen={onOpen} readOnly={restricted}/></>:null
  const disabled=restricted||!lane||!!analysis.issues.length||!target||!robot
  const requiresWorld=isG1(robot)&&lane?.policy&&!props.manual
  const draftTitle=!draftGoal||stopIntent(draftGoal)?tr('请填写行走目标','Enter a walking goal'):''
  const draftDisabled=disabled||Boolean(draftTitle)
  const generating=busy.startsWith('draft')
  const issue=analysis.issues[0]
  const invalidTarget=live?.query!==undefined&&!liveQuery.safeParse(live.query).success
  const patchStatus=error||(invalidTarget&&tr('请填写有效的 S1 目标描述。','Enter a valid S1 target description.'))||message||(generating?(busy==='draft-run'?tr('正在生成，完成后将立即仿真。','Planning, then running immediately.'):tr('正在生成草稿，未执行动作。','Drafting without motion.')):runningLabel)||issue?.message||(!robot?tr('请绑定机器人','Bind a robot'):!target?tr('请启动物理世界','Start physics'):requiresWorld?tr('准备 G1 将重建当前世界，不会执行动作。','Prepare G1 rebuilds the world without motion.'):tr('已自动验码','Code checked')+' · '+lane?.steps+tr(' 步',' steps')+' · '+Number((lane?.durationS??0).toFixed(2))+' s')
  const info=<div className="cc-status" data-testid="canvas-state" role={error?'alert':'status'} data-ok={Boolean(!error&&!issue&&!requiresWorld)}>{patchStatus}</div>
  const stop=<button className="cc-stop" data-testid="canvas-stop" type="button" disabled={(!active&&!generating)||busy==='stop'} onClick={()=>{
    if(generating){++ticket.current;setBusy('');inform(tr('已取消后续操作，迟到结果将被忽略。已发出的模型请求可能计费。','Cancelled follow-up actions. Late results will be ignored. Submitted requests may incur costs.'))}
    else steer(true)
  }}>{generating?tr('取消生成','Cancel plan'):tr('停止','Stop')}</button>
  const chooseTarget=analysis.lanes.length>1&&<select aria-label={tr('执行目标','Test target')} value={lane?.robot.id}
    onChange={e=>{pickLane(e.target.value);fresh();inform('');setFailure('');setFocus('');setTask(undefined)}}
    disabled={restricted}>{analysis.lanes.map(l=><option value={l.robot.id} key={l.robot.id}>{l.robot.label} · {l.robot.config.entityId}</option>)}</select>
  if(minimized||!mode)return <div data-lyapunov-shortcuts="ignore" className="lya-composer" data-mini="true" style={{inset:'auto 12px 12px 12px',height:'auto',borderRadius:10,border:'1px solid var(--lya-line-2)'}}>
    <style>{composerStyle}</style><div className="cc-foot">{info}{stop}
      <button type="button" className="cc-primary" data-testid="mission-restore" onClick={()=>{collapse(false);onOpen(lastPage.current==='mission'?'mission':'canvas')}}>
        {lastPage.current==='mission'?tr('返回任务','Back to mission'):tr('返回画布','Back to canvas')}
      </button></div>
  </div>
  if(mode==='mission')return <div className="lya-composer" data-mission="true" data-lyapunov-shortcuts="ignore">
    <style>{composerStyle}</style>
    <ControlMission key={taskKey} tr={tr} robot={robot?.name} state={state} feed={feed}
      draft={taskDraft} edit={change=>{
        editTask(change)
        if(change.goal===undefined&&state?.phase==='loaded'){
          prepared.current=undefined
          fresh();watchTarget(undefined);inform('')
        }
      }} focus={focus} onFocus={setFocus}
      lanes={chooseTarget} session={useSession} s1={live?.query}
      camera={lane?.vla?.config.source==='session'?lane.vla.config.camera||'free':undefined}
      stopIntent={stopIntent(active?focus:taskDraft.goal)}
      onBack={()=>active?collapse(true):onOpen('root')} onCanvas={()=>onOpen('canvas')}
      onPrepare={prepare} onCheck={()=>run(false,taskDraft)}
      onSubmit={()=>active?steer(stopIntent(focus)):run(true,taskDraft)}
      onStop={()=>{
        if(busy==='mission'){
          ++ticket.current
          setBusy('')
          inform(tr('已取消启动，迟到回执不会继续任务。','Start cancelled. Late replies will not continue the task.'))
        }else steer(true)
      }}
      disabled={disabled} requiresWorld={!!requiresWorld} busy={busy} locked={restricted} readOnly={readOnly}
      status={requiresWorld||!target||!robot||issue ? patchStatus : message || runningLabel ||
        (taskDraft.goal.trim() ? tr('将使用当前机器人和画布绑定。','Uses the current robot and canvas bindings.') : tr('请输入任务目标。','Enter a goal.'))}
      problem={error||issue?.message||(readOnly?tr('当前只读，不能启动或改令。','Read only. Start and redirect are disabled.'):undefined)}/>
  </div>
  if(available)return <div className="lya-composer" data-testid={'robot-'+mode+'-page'} data-compact="true" data-lyapunov-shortcuts="ignore">
    <style>{composerStyle}</style>
    <aside className="cc-layer"><div className="cc-bar"><button type="button" className="lya-back" onClick={()=>onOpen('root')}>{tr('‹ 实例','‹ Robot')}</button>
      <strong>{nodeTitle(mode as CanvasKind,tr)}</strong></div>
      {mode==='s1'&&lane&&lane.s1.length>1&&<label className="cc-skill-picker">{tr('编辑技能','Edit skill')}
        <select data-testid="canvas-skill-picker" value={section?.id} onChange={e=>pick(e.target.value)}>
          {lane.s1.map((n,i)=><option key={n.id} value={n.id}>{i+1} · {n.label}</option>)}
        </select>
      </label>}
      {inspect}
      {error&&<div className="cc-alert">{error}</div>}
      <div className="cc-panel-note">{section?tr('编辑实时更新画布草稿。运行前会再次检查绑定。','Edits update this draft. Bindings are checked before running.'):tr('该节点尚未加入画布。先设置参数，再接入。','Set up this node before adding it to the canvas.')}</div>
      <div className="cc-foot"><button className="cc-primary" data-testid="layer-to-canvas" type="button" disabled={!section&&(!unbound||restricted)} onClick={()=>{
        if(!section&&unbound){
          const value={...unbound,x:30,y:canvas.nodes.reduce((v,n)=>Math.max(v,n.y+139),50)}
          if(canvas.nodes.length>=64){setFailure(tr('最多 64 个节点','Limit of 64 nodes'));return}
          mutate(mode==='s1'?placeSkill(canvas,value,tr,lane?.robot.id,true):addAndWire(canvas,value));pick(value.id)
        }
        onOpen('canvas');setPane('params');setShelf(false)
      }}>{section?tr('打开控制画布','Open control canvas'):tr('接入控制画布','Add to control canvas')}</button></div></aside>
  </div>
  const tab=(kind:typeof pane,title:string)=> <button className="cc-switch" type="button" data-testid={'canvas-tab-'+kind} aria-pressed={pane===kind} onClick={()=>{
    setPane(pane===kind?undefined:kind);if(narrow())setShelf(false)
  }}>{title}</button>
  return <div ref={holder} className="lya-composer" role="region" aria-label={tr('机器人控制画布','Robot control canvas')} data-testid="control-canvas" data-lyapunov-shortcuts="ignore"
    onKeyDown={event=>{
      if(event.nativeEvent.isComposing)return
      if(event.key==='Escape'){if(pane)setPane(undefined);else if(shelf&&narrow())setShelf(false);else if(!active)onOpen('root')}
      if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='z'&&!restricted&&!(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)){
        event.preventDefault();event.shiftKey?doc.redo():doc.undo();fresh();inform('')
      }
    }}>
    <style>{composerStyle}</style>
    <header className="cc-bar">
      <button className="lya-back" type="button" data-testid="canvas-back" disabled={!!busy} onClick={()=>active?collapse(true):onOpen('root')}>{tr('‹ 3D 场景','‹ 3D')}</button>
      <strong className="cc-secondary">{tr('控制画布','Control canvas')}</strong>
      <input data-testid="canvas-name" value={canvas.name} disabled={restricted} maxLength={80} onChange={e=>mutate({...canvas,name:e.target.value})} aria-label={tr('画布名称','Canvas name')}/>
      <span className="cc-gap"/>
      <button type="button" data-testid="canvas-mission" disabled={!!busy} onClick={()=>onOpen('mission')}>{tr('任务对话','Mission')}</button>
      <button className="cc-switch" type="button" data-testid="canvas-palette" aria-pressed={shelf} onClick={()=>{setShelf(!shelf);if(narrow())setPane(undefined)}}>{tr('组件和模板','Library')}</button>
      <button type="button" data-testid="canvas-arrange" disabled={restricted||canvas.nodes.length<2}
        onClick={()=>{mutate(arrangeCanvas(canvas));refit(n=>n+1);pick(undefined);setPane(undefined);if(narrow())setShelf(false)}}>{tr('整理布局','Arrange')}</button>
      {tab('params',tr('属性','Edit'))}{tab('code',tr('代码','Code'))}{tab('run',tr('回读','Result'))}
      <button data-testid="canvas-more" type="button" aria-pressed={importOpen} onClick={()=>setImportOpen(!importOpen)}>{tr('文件','File')} ▾</button>
    </header>
    {importOpen&&<nav className="cc-bar">
      <button type="button" disabled={restricted} onClick={()=>{mutate({version:1,name:tr('新画布','New canvas'),nodes:[],edges:[]});pick(undefined);setFocus('');setPane(undefined);setShelf(true)}}>{tr('空白画布','New')}</button>
      <button type="button" disabled={!doc.canUndo||restricted} onClick={()=>{doc.undo();fresh();inform('')}}>{tr('撤销','Undo')}</button>
      <button type="button" disabled={!doc.canRedo||restricted} onClick={()=>{doc.redo();fresh();inform('')}}>{tr('重做','Redo')}</button>
      <button type="button" data-testid="canvas-save" disabled={restricted} onClick={doc.save}>{doc.saved?tr('已保存','Saved'):tr('保存草稿','Save')}</button>
      <button type="button" data-testid="canvas-restore" disabled={restricted} onClick={()=>{doc.restore();fresh()}}>{tr('恢复草稿','Restore')}</button>
      <button type="button" data-testid="canvas-import" disabled={restricted} onClick={()=>file.current?.click()}>{tr('导入','Import')}</button>
      <input type="file" ref={file} accept=".json" hidden onChange={e=>{void readFile(e.target.files?.[0]);e.target.value=''}}/>
      <button type="button" data-testid="canvas-export" onClick={()=>{try{sendFile('control-canvas.json',serializeCanvasDocument(canvas))}catch(e){setFailure(String(e))}}}>{tr('导出画布','Export')}</button>
      <button type="button" disabled={!lane} onClick={()=>lane&&sendFile('control.cap',lane.program)}>{tr('导出 S0','Save S0')}</button>
    </nav>}
    <div className="cc-main" data-pane={pane} data-library={shelf}>
      {shelf&&<div className="cc-palette"><ControlCanvasShelf robots={robots} readOnly={restricted} tr={tr} onAdd={(kind,cfg)=>insert(kind,undefined,undefined,cfg)} onTemplate={template} activeTemplate={G1_TEMPLATES.find(t=>t.canvas.name===canvas.name)?.id}/></div>}
      <div className="cc-stage"><ControlCanvasStage key={layoutVersion} tr={tr} selectedId={chosen} canvas={canvas} readOnly={restricted} onChange={mutate}
        onSelect={select} onDropNode={(kind,x,y,cfg,onto)=>insert(kind,x,y,kind==='robot'?{entityId:cfg?.entityId,robot:cfg?.robot}:kind==='s1'?cfg:undefined,onto)}/></div>
      {pane&&<aside className="cc-inspector">
        <div className="cc-tabs"><strong>{pane==='params'?tr('节点属性','Properties'):pane==='code'?tr('生成的 S0','Generated S0'):tr('运行回读','Runtime')}</strong>
        <span className="cc-gap"/><button aria-label={tr('收起','Collapse')} type="button" onClick={()=>setPane(undefined)}>×</button></div>
        {pane==='params'?(inspect??<div className="cc-info">{tr('选择节点编辑参数。可从组件库拖入机器人、模型和动作。','Select a node or drag one in from the library.')}</div>):pane==='code'?
          <div className="cc-info" data-testid="canvas-code">
            {analysis.issues.map((e,i)=><div className="cc-alert" key={i}>{e.message}</div>)}
            {analysis.lanes.map(l=><div key={l.robot.id} className="cc-lane">
              <strong>{robots.find(r=>r.entityId===l.robot.config.entityId)?.name||l.robot.label}</strong>
              <p className="cc-muted">
                {l.s1.length>0&&<span className="cc-skill-sequence" data-testid="canvas-skill-sequence">
                  {l.s1.map((n,i)=><button key={n.id} type="button" onClick={()=>select(n.id)} title={n.label}>
                    {i+1} · {n.label || 'S1'}{(n.config.repeat??1)>1?' ×'+n.config.repeat:''}
                  </button>)}<span>→ S0</span>
                </span>}
                {l.steps} {tr('步','steps')} · {Number(l.durationS.toFixed(2))} s</p>
              <pre className="cc-program">{l.program}</pre>
              <button className="cc-action" type="button" onClick={()=>select(l.s0[0]?.id)}>{tr('编辑动作','Edit actions')} →</button>
              <button className="cc-action" type="button" onClick={()=>sendFile('control.cap',l.program)}>{tr('下载代码','Export code')}</button>
            </div>)}
            <small>{tr('接线或参数变化后自动重新编译并检查语法。关节、世界与权重在仿真前核对。','Recompiled on every edit. Binding and joint checks run against the simulator.')}</small>
          </div>:
          <div className="cc-info" data-testid="canvas-result">
            {!state?<p>{tr('选择「检查绑定」或「仿真测试」读取实际状态。','Check the binding or test in simulation.')}</p>:<>
              <strong>{runningLabel} · {state.step}/32</strong>
              <div className="cc-metrics">
                <div><small>{tr('物理步','Physics step')}</small><b>{state.feedback.stepIndex}</b></div>
                <div><small>{tr('仿真秒','Sim time')}</small><b>{state.feedback.simTime.toFixed(2)}</b></div>
                {state.sourceResult&&<>
                  <div><small>{tr('控制周期','Cycles')}</small><b>{state.sourceResult.controls}</b></div>
                  <div><small>{tr('动作段','Segments')}</small><b>{state.sourceResult.segments??1}</b></div>
                  {state.sourceResult.minHeightM!=null&&<div><small>{tr('最低高度','Min height')}</small><b>{state.sourceResult.minHeightM.toFixed(3)} m</b></div>}
                  {state.sourceResult.maxTiltRad!=null&&<div><small>{tr('最大倾角','Peak tilt')}</small><b>{state.sourceResult.maxTiltRad.toFixed(3)} rad</b></div>}
                  {state.sourceResult.visualSamples!=null&&<>
                    <div><small>{tr('视觉采样','Visual samples')}</small><b>{state.sourceResult.visualSamples}</b></div>
                    <div><small>{tr('视觉保持','Visual holds')}</small><b>{state.sourceResult.visualHolds??0}</b></div>
                    <div><small>{tr('达到目标面积','Target area met')}</small><b>{state.sourceResult.visualArrivals??0}</b></div>
                  </>}
                  {Boolean(state.sourceResult.predictions)&&<div><small>WAM</small><b>{state.sourceResult.predictions}</b></div>}
                </>}
              </div>
              {state.focus&&<p>{state.focus}</p>}
              {state.intentSource&&<div data-testid="canvas-intent-source">
                {state.intentSource==='local-gait'?tr('指令来源 · 本地行走解析','Intent · local gait parser'):tr('指令来源 · 会话模型','Intent · session model')}
              </div>}
              {state.phase==='running'&&state.pendingCall&&<div data-testid="canvas-s2-pending">
                {tr('S2 已发起下一段规划，当前仍在执行','S2 requested the next plan. Still executing')} <code>{state.pendingCall}</code>
              </div>}
              {state.redirectMs!=null&&Number.isFinite(state.redirectMs)&&state.redirectMs>=0&&
                <small data-testid="canvas-redirect-latency">
                  {tr('改令到首个控制设定','Redirect to first control target')} · {state.redirectMs.toFixed(1)} ms
                  {tr('（不含物理响应）',' (excludes physical response)')}
                </small>}
              {!error&&state.profile.policy&&prepared.current?.controller.controlId===state.controlId&&
                (state.phase==='loaded'||state.phase==='completed'||state.phase==='stopped')&&
                <small data-testid="canvas-binding-ready">{tr('已检查策略绑定，同配置可复用。','Binding checked. Reusable with the same settings.')}</small>}
              <div>{state.route??state.profile.supervisor?.preset??'S0'}</div>
              {state.history.length>0&&<pre className="cc-program">{state.history.join('\n')}</pre>}
              <details><summary>{tr('关节读数','Joints')}</summary>{state.joints.map((j,i)=><div key={j.name}>{j.name} · {state.feedback.positions[i]?.toFixed(3)} {j.unit}</div>)}</details>
              {state.lastPolicyRun&&<small>{state.lastPolicyRun}</small>}
              <p className="cc-muted">{tr('程序结束表示动作已执行，任务结果以场景观测为准。','Check the scene to verify the task outcome.')}</p>
            </>}
          </div>}
      </aside>}
    </div>
    {(hasSkills||useSession||live)&&<div className="cc-notes">
      {hasSkills&&<div className="cc-note" data-testid="canvas-skill-note">
        {tr('先按连线执行 S1 技能，再运行 S0。','S1 skills run in link order, followed by S0. ')}
        {useSession&&tr('仿真测试不再使用旧模型目标。','Simulate ignores the saved model goal. ')}
        {tr('临时指令优先。','A priority goal takes precedence.')}
      </div>}
      {live&&<div className="cc-note" data-testid="canvas-live-note">
        {active?tr('S1 视觉跟随运行中','S1 tracking active'):tr('已配置 S1 视觉跟随','S1 tracking configured')}
        {' · '}{live.camera} · {live.query!==undefined
          ? <>{tr('开放词汇','Open vocabulary')} · {live.query.trim()||tr('待填写目标','Enter a target')}
              {!active&&tr(' · 检查绑定或运行即允许将 S1 画面与描述发给本机视觉服务。',' · Checking or running sends S1 frames and description to the local vision service.')}</>
          : {red:tr('红色','Red'),green:tr('绿色','Green'),blue:tr('蓝色','Blue')}[live.color]}
        {tr(' 丢失目标时站稳。',' Holds if lost.')}
        {active&&<strong>{tr('改令仅更换动作。换跟随目标请先停止。',' Redirect changes motion only. Stop first to change the target.')}</strong>}
      </div>}
      {useSession&&<div className="cc-note" data-testid="canvas-model-note">
        {canDraft&&!active&&!requiresWorld&&tr('生成 S0 只更新草稿。','Generate S0 updates the draft only. ')}
        {canPlan&&!active&&!requiresWorld&&tr('S1 编排会替换当前链的技能和 S0，可撤销。','S1 replaces this chain’s skills and S0. Undo is available. ')}
        {tr('调用会话模型时会发送指令和状态','Session model requests include the goal and state')}{lane?.vla?.config.source==='session'?tr('、会话相机画面',' and session camera frames'):''}
        {tr('，可能计费。',' and may incur costs.')}
        {!live&&!hasSkills&&tr('仿真时有目标则优先执行目标。',' Simulate prioritizes a supplied goal.')}
      </div>}
    </div>}
    <footer className="cc-foot">
      {chooseTarget}
      {info}
      <input data-testid="canvas-focus-command" value={focus} onChange={e=>setFocus(e.target.value)} placeholder={active?tr('输入新动作，回车改令','Enter a new motion'):useSession&&s2Focus&&!live&&!hasSkills?s2Focus:tr('临时指令优先，可留空','Optional priority goal')} aria-label={tr('人类重点指令','Priority goal')} disabled={readOnly||!!busy||state?.phase==='stopping'} onKeyDown={e=>{
        if(e.key==='Enter'&&!e.repeat&&!e.nativeEvent.isComposing&&state?.phase==='running'&&focus.trim()){e.preventDefault();steer(stopIntent(focus))}
      }}/>
      {!active&&requiresWorld?<button type="button" data-testid="canvas-prepare" className="cc-primary" disabled={disabled} onClick={prepare}>{busy==='prepare'?tr('准备中…','Preparing…'):tr('准备 G1 · 重建世界','Prepare G1 world')}</button>:<>
        {!active&&canPlan&&<>
          {canDraft&&<button type="button" className="cc-boundary" data-testid="canvas-draft" onClick={()=>draft('draft')}
            disabled={draftDisabled} title={draftTitle||tr('只生成 S0 草稿，不执行动作','Draft S0 without motion')}>
            {busy==='draft'?tr('生成中…','Generating…'):tr('生成 S0','Generate S0')}
          </button>}
          <button type="button" className="cc-boundary" data-testid="canvas-draft-s1" onClick={()=>draft('draft-plan')}
            disabled={draftDisabled} title={draftTitle||tr('生成可编辑的 S1 和 S0，不会运动','Draft editable S1 and S0 without motion')}>
            {busy==='draft-plan'?tr('编排中…','Planning…'):hasSkills?tr('重新编排','Replan S1'):tr('生成 S1','Generate S1')}
          </button>
          <button type="button" className="cc-primary" data-testid="canvas-plan-run" onClick={()=>draft('draft-run')}
            disabled={draftDisabled} title={draftTitle||tr('生成技能并立即在当前仿真世界中运行','Generate skills and run immediately in this simulation')}>
            {busy==='draft-run'?tr('规划中…','Planning…'):tr('生成并仿真','Plan and simulate')}
          </button>
        </>}
        {!active&&<button type="button" className="cc-boundary" data-testid="canvas-check" disabled={disabled} onClick={()=>run(false)}>{tr('检查绑定','Check')}</button>}
        <button type="button" className={canPlan&&!active?'cc-boundary':'cc-primary'} data-testid="canvas-run" title={!active&&stopIntent(focus)?tr('当前未运行，请输入运动指令。','Nothing is running. Enter a motion command.'):undefined} disabled={active?!!busy||state?.phase!=='running'||!focus.trim()||readOnly:disabled||stopIntent(focus)}
          onClick={()=>active?steer(stopIntent(focus)):run(true)}>{busy&&!generating?tr('处理中…','Working…'):active?tr('改令','Redirect'):focus.trim()?tr('执行指令','Run goal'):tr('仿真测试','Simulate')}</button>
        {stop}
      </>}
      {state&&<button className="cc-boundary" type="button" data-testid="canvas-view" onClick={()=>{collapse(true);props.onView?.(state.entityId)}}>{tr('看 3D','3D')}</button>}
    </footer>
  </div>
}
