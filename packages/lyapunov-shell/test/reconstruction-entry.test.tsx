import {expect,test} from 'bun:test'
import {createRequire} from 'node:module'
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {clearReconstructionRequests,ReconstructionDrop,reconstructionCandidate,requestReconstruction,requestSand3D,useReconstructionEntry} from '../src/reconstruction-entry.tsx'

const photos=[new File(['a'],'a.jpg'),new File(['b'],'b.PNG')]
const video=new File(['v'],'v.MOV')
test('重建候选仅接受多张照片或一个视频',()=>{
 expect(reconstructionCandidate([new File(['t'],'invalid.mp4',{type:'text/plain'})])).toBe(false)
 expect(reconstructionCandidate(photos)).toBe(true)
 expect(reconstructionCandidate([video])).toBe(true)
 for(const batch of [[],photos.slice(1),[...photos,video],[video,video],[...photos,new File(['t'],'x.txt')]])expect(reconstructionCandidate(batch)).toBe(false)
})

test('原生输入框的附件及重建选择、未挂载请求、会话与隐藏标签隔离',async()=>{
 const req=createRequire(new URL('../../../.upstream/deepseek-harness-0.4.0-rc.1/package.json',import.meta.url))
 const {JSDOM}=req('jsdom')
 const dom=new JSDOM('<div id="root"></div>',{pretendToBeVisual:true})
 const w=dom.window
 w.HTMLDialogElement.prototype.showModal=function(){this.open=true}
 w.HTMLDialogElement.prototype.close=function(){this.open=false}
 const saved=new Map<string,PropertyDescriptor|undefined>()
 for(const [key,value] of Object.entries({window:w,document:w.document,Event:w.Event,IS_REACT_ACT_ENVIRONMENT:true,DataTransfer:class{
  files:File[]=[]
  items={add:(file:File)=>this.files.push(file)}
 }})){
  saved.set(key,Object.getOwnPropertyDescriptor(globalThis,key))
  Object.defineProperty(globalThis,key,{value,configurable:true})
 }
 const root=createRoot(document.querySelector('#root')!)
 const received:string[]=[]
 const opened:File[][]=[]
 const attached:File[][]=[]
 function Receiver({id,visible=true}:{id:string;visible?:boolean}){
  useReconstructionEntry(id,files=>received.push(id+':'+files.length),visible,()=>received.push(id+':sand3d'))
  return null
 }
 try{
  requestReconstruction('a',photos,()=>{})
  await act(()=>root.render(<><Receiver id="a" visible={false}/><Receiver id="b"/></>))
  expect(received).toEqual([])
  await act(()=>root.render(<><Receiver id="a"/><Receiver id="a"/><Receiver id="b"/></>))
  requestReconstruction('a',[],()=>{})
  requestReconstruction('b',[video],()=>{})
  expect(received).toEqual(['a:2','a:0','b:1'])
  requestSand3D('b',()=>{})
  requestSand3D('c',()=>{})
  expect(received.slice(-1)).toEqual(['b:sand3d'])
  await act(()=>root.render(<Receiver id="c"/>))
  expect(received.slice(-1)).toEqual(['c:sand3d'])
  await act(()=>root.render(<div data-composer-card data-composer-session="a">
   <ReconstructionDrop sessionId="a" tr={zh=>zh} open={files=>opened.push(files)}/>
   <input hidden multiple type="file" onChange={e=>attached.push(Array.from(e.target.files!))}/>
  </div>))
  const picker=document.querySelector('input')!
  Object.defineProperty(picker,'files',{writable:true,value:[]})
  const modal=document.querySelector('dialog')!
  const drop=async(files:File[])=>{
   const event=new Event('drop',{bubbles:true,cancelable:true})
   Object.defineProperty(event,'dataTransfer',{value:{files,items:[]}})
   await act(()=>{picker.dispatchEvent(event)})
   return event.defaultPrevented
  }
  expect(await drop(photos.slice(1))).toBe(false)
  expect(await drop([...photos,video])).toBe(false)
  expect(await drop(photos)).toBe(true)
  expect(modal.getAttribute('aria-modal')).toBe('true')
  await act(()=>modal.querySelectorAll('button')[0]!.click())
  expect(attached).toEqual([photos])
  expect(opened).toEqual([])
  expect(modal.hasAttribute('aria-modal')).toBe(false)
  expect(await drop([video])).toBe(true)
  await act(()=>modal.querySelectorAll('button')[1]!.click())
  expect(opened).toEqual([[video]])
  expect(attached).toEqual([photos])
  expect(await drop(photos)).toBe(true)
  await act(()=>modal.querySelectorAll('button')[2]!.click())
  expect(opened).toHaveLength(1)
  expect(attached).toHaveLength(1)
  picker.disabled=true
  expect(await drop([video])).toBe(true)
  expect(modal.textContent).not.toContain('添加到消息')
  expect(modal.querySelector('button')?.textContent).toBe('用于 3DGS 重建')
  await act(()=>modal.querySelector('button')!.click())
  expect(opened).toEqual([[video],[video]])
  expect(attached).toEqual([photos])
  expect(await drop(photos.slice(0,1))).toBe(true)
  expect(modal.textContent).toContain('1 张照片')
 }finally{
  await act(()=>root.unmount())
  clearReconstructionRequests()
  dom.window.close()
  for(const [key,desc] of saved)if(desc)Object.defineProperty(globalThis,key,desc);else Reflect.deleteProperty(globalThis,key)
 }
})
