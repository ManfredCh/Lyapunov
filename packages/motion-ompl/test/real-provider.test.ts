/** 原 motion_path 工具 + 真实 MuJoCo/OMPL；未提供可用 Python 时明确跳过，不代替正式场景验收。 */
import { executeToolCall } from '../../lyapunov-contracts/src/tool-input.ts'
import { resolveSdkPython } from '../../lyapunov-product-bundle/src/sdk-python.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {spawnSync} from 'node:child_process'
import {Context} from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import Commands from '@deepseek-ai/dsh-commands'
import Jobs from '@deepseek-ai/dsh-jobs-local'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import {SessionId} from '@deepseek-ai/dsh-session'
import {ToolCallId} from '@deepseek-ai/dsh-llm'
import {mountAgentLoopTestDependencies,mountAgentLoopTestHarness} from '@deepseek-ai/dsh-agent-loop-testkit'
import * as ompl from '../src/plugin.ts'

const root=resolve(import.meta.dirname,'../../..')
const {python}=resolveSdkPython(root,'mujoco')
test('真实工具在通路、完全阻断和可绕行障碍下输出可独立核对的规划', {skip:existsSync(python)?false:`缺少 MuJoCo/OMPL 解释器：${python}`,timeout:60_000},async()=>{
 const work=await realpath(await mkdtemp(join(tmpdir(),'motion-ompl 规划-')))
 const modelPath=(name:string)=>join(work,'模型 '+name+'.xml')
 const xml=(barrier:boolean,two:boolean)=>`<mujoco model="ompl-probe"><option gravity="0 0 0"/><worldbody>${barrier?'<geom name="barrier" type="box" pos="0 0 0" size="0.08 0.2 0.2"/>':''}<body name="slider"><joint name="x" type="slide" axis="1 0 0" limited="true" range="-1 1"/>${two?'<joint name="y" type="slide" axis="0 1 0" limited="true" range="-0.8 0.8"/>':''}<include file="moving.xml"/></body></worldbody></mujoco>`
 await writeFile(join(work,'moving.xml'),'<mujocoinclude><geom name="moving" type="sphere" size="0.08" mass="1"/></mujocoinclude>')
 for(const [name,barrier,two] of [['free',false,false],['blocked',true,false],['detour',true,true]] as const)await writeFile(modelPath(name),xml(barrier,two))
 const ctx=new Context()
 try{
  await ctx.plugin(Timer);await mountAgentLoopTestDependencies(ctx);await ctx.plugin(Commands);await ctx.plugin(Jobs);await ctx.plugin(Subprocess);await ctx.plugin(ToolJobs)
  const harness=await mountAgentLoopTestHarness(ctx),agent=await harness.create(SessionId('ompl-real-test'),{},{cwd:work})
  await ctx.plugin(ompl,{python})
  const request=(name:string,two=false)=>({modelPath:modelPath(name),entityId:'slider',modelVersion:1,expectedGeneration:1,collisionContextVersion:'fixture',jointNames:two?['x','y']:['x'],startPositions:two?[-.8,0]:[-.8],goalPositions:two?[.8,0]:[.8],minPoints:two?100:30,durationS:2,timeoutS:1.5})
  const call=(name:string,input:Record<string,unknown>)=>executeToolCall(ctx, {name:'motion_path',arguments:{request_json:JSON.stringify(input)},callId:ToolCallId('ompl-'+name),signal:AbortSignal.timeout(30_000),agent})
  const run=async(name:string,input=request(name))=>{
   const response=await call(name,input)
   assert.equal(response.isError,false,JSON.stringify(response))
   const result=JSON.parse((response.value as {result:string}).result)
   assert.equal(result.provider,'ompl')
   const {noSolution,reason,collisionChecks,rejectedStates}=result
   console.info(name,{noSolution,reason,collisionChecks,rejectedStates})
   return result
  }
  const free=await run('free'),blocked=await run('blocked'),detour=await run('detour',request('detour',true))
  assert.equal(free.noSolution,false);assert.ok(free.plan.points.length>=30);assert.ok(Math.abs(free.plan.points[0].positions[0]+.8)<1e-5);assert.ok(Math.abs(free.plan.points.at(-1).positions[0]-.8)<1e-5)
  assert.equal(blocked.noSolution,true);assert.ok(blocked.rejectedStates>0);assert.equal(blocked.plan,undefined)
  for(const [name,positions] of Object.entries({'invalid-start':{startPositions:[-1.1]},'invalid-goal':{goalPositions:[1.1]}})){
   const result=await run(name,{...request('free'),...positions})
   assert.equal(result.noSolution,true);assert.equal(result.plan,undefined)
  }
  // 仍用二维模型，但只规划 x。固定的 y 不在 OMPL 状态空间中，也必须遵守模型限位。
  const fixed=(y:number)=>({...request('detour'),fixedJoints:{y}})
  for(const y of [-.8,.8])assert.equal((await run('fixed-'+y,fixed(y))).noSolution,false)
  for(const y of [-1.1,1.1]){
   const response=await call('invalid-fixed-'+y,fixed(y))
   assert.equal(response.isError,true)
   assert.match(JSON.stringify(response.error),/INVALID_JOINT_VECTOR: fixedJoints/)
  }
  assert.equal(detour.noSolution,false);assert.ok(detour.plan.points.length>=100);assert.ok(detour.collisionChecks>=detour.plan.points.length)
  // 独立读取 MuJoCo 模型，核对端点有效、直线中点碰撞及绕行路径每段十等分的限位和接触。
  const checker=`import json,sys,mujoco,pathlib
r=json.load(sys.stdin.buffer)
m=mujoco.MjModel.from_xml_string(pathlib.Path(r['modelPath']).read_text(encoding='utf-8'))
d=mujoco.MjData(m)
def valid(q):
    if not all(lo <= x <= hi for x,(lo,hi) in zip(q,m.jnt_range,strict=True)):
        raise ValueError(f'joint limit: {q}')
    d.qpos[:]=q
    mujoco.mj_forward(m,d)
    return not any(c.dist < -0.0001 for c in d.contact)
a,b=r['startPositions'],r['goalPositions']
midpoint_blocked=not valid([(x+y)/2 for x,y in zip(a,b)])
if not valid(a) or not valid(b) or not midpoint_blocked:
    raise ValueError('expected free endpoints and blocked midpoint')
p=r['points']
samples=0
for i in range(len(p)-1):
    for k in range(11):
        t=k/10
        if not valid([(1-t)*x+t*y for x,y in zip(p[i]['positions'],p[i+1]['positions'])]):
            raise ValueError(f'collision: segment={i} sample={k}')
        samples+=1
print(json.dumps({'midpointBlocked':midpoint_blocked,'samples':samples,'maxY':max((abs(x['positions'][1]) for x in p),default=0)}))`
  const check=(name:'blocked'|'detour',points:{positions:number[]}[])=>{
   const input=request(name,name==='detour')
   const checked=spawnSync(python,['-c',checker],{cwd:work,input:JSON.stringify({...input,points}),encoding:'utf8'})
   assert.equal(checked.status,0,checked.stderr)
   const independent=JSON.parse(checked.stdout)
   if(name==='detour'){
    assert.deepEqual(points[0].positions,input.startPositions)
    assert.deepEqual(points.at(-1)!.positions,input.goalPositions)
    assert.ok(independent.samples>=1000);assert.ok(independent.maxY>.28)
   }
   console.info(name,independent)
  }
  check('blocked',[])
  check('detour',detour.plan.points)
  const background:any=await executeToolCall(ctx, {name:'motion_path',arguments:{request_json:JSON.stringify(request('detour',true)),background:true},callId:ToolCallId('ompl-background'),signal:AbortSignal.timeout(30_000),agent})
  assert.equal(background.isError,false,JSON.stringify(background));const started=JSON.parse(background.value.result);assert.equal(started.status,'running')
  const read:any=await executeToolCall(ctx, {name:'job_output',arguments:{job_id:started.jobId,wait:true,timeout_ms:30_000},callId:ToolCallId('ompl-job-output'),signal:AbortSignal.timeout(35_000),agent})
  assert.equal(read.isError,false,JSON.stringify(read));assert.equal(read.value.job.status,'completed')
  const output=read.value.text;assert.ok(output)
  const line=output.split('\n').findLast((value:string)=>value.startsWith('LYAPUNOV_RESULT='));assert.ok(line)
  const backgroundPlan=JSON.parse(line.slice('LYAPUNOV_RESULT='.length));assert.equal(backgroundPlan.noSolution,false);assert.ok(backgroundPlan.plan.points.length>=100)
  check('detour',backgroundPlan.plan.points)
 }finally{await ctx.fiber.dispose();await rm(work,{recursive:true,force:true})}
})
