import type {Context} from '@deepseek-ai/cordis'
import {RUN_CODE_NAME,ToolArgsError,type ToolBatchInput,type ToolBatchResult,type ToolDefinition,type ToolExecutionInput,type ToolExecutionResult} from '@deepseek-ai/dsh-tools'
import {ToolExecutionPipeline,type ToolExecutionSource} from '@deepseek-ai/dsh-tools/pipeline'

/** 通过 DSH 0.3.0 原生 ToolExecutionPipeline / ToolsService 执行单次工具调用，沿用同一 pre-execute/guard/result 管线。 */
export async function executeToolCall(ctx:Context,input:ToolExecutionInput):Promise<ToolExecutionResult>{
 const tools=((typeof ctx.get==='function'?ctx.get('tools'):undefined)??(ctx as {tools?:unknown}).tools) as {
  checkGuards?:unknown
  get?:(name:string,scope?:unknown)=>ToolDefinition|undefined
  execute?:(input:unknown)=>Promise<unknown>
 }|undefined
 if(typeof tools?.checkGuards!=='function'&&typeof tools?.execute==='function')return await tools.execute(input) as ToolExecutionResult
 if(input.name===RUN_CODE_NAME&&typeof tools?.execute==='function'){
  const args=typeof input.arguments==='string'?input.arguments:JSON.stringify(input.arguments??{})
  const batch=await tools.execute({calls:[{type:'tool-call',id:input.callId,name:input.name,arguments:args}],agent:input.agent,signal:input.signal} satisfies ToolBatchInput) as ToolBatchResult
  return batch.results[0]!.result
 }
 const source:ToolExecutionSource={
  get:(name,scope,toolStep)=>{
   const entry=tools?.get?.(name,scope)
   return entry!==undefined&&(toolStep?.declares?.(entry)??true)?entry:undefined
  },
 }
 const pipeline=new ToolExecutionPipeline(ctx,source)
 const prepared=await pipeline.prepare(input)
 const outcome=prepared.kind==='dispatch'?await pipeline.dispatch(prepared.exec):prepared
 return pipeline.complete(prepared.exec,outcome)
}

/** Tool/PTC兼容完整flat对象与{input:对象}；仍交原defineTool严格校验，不改Command/UI合同。 */
export function compatibleToolInput(tool:ToolDefinition):ToolDefinition {
 const properties=tool.parameters.properties as Record<string,unknown>|undefined
 if(!properties||Object.keys(properties).length!==1||!Object.hasOwn(properties,'input'))return tool
 return {...tool,execute:(args,exec)=>{
  if(!args||typeof args!=='object'||Array.isArray(args))return tool.execute(args,exec)
  if(Object.hasOwn(args,'input')){
   if(Object.keys(args).length!==1)throw new ToolArgsError(['mixed flat and nested input is not allowed'])
   return tool.execute(args,exec)
  }
  return tool.execute({input:args},exec)
 }}
}
