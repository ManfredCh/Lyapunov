import {useLayoutEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'

type Receive = (files: File[]) => void
type Entry = { reconstruction: Receive; sand3d?: () => void }
const receivers = new Map<string, Set<Entry>>()
const pending = new Map<string,File[]>()
const pendingGenerator = new Set<string>()

export function requestSand3D(sessionId:string, reveal:()=>void) {
 if (!sessionId) return
 reveal()
 const open=receivers.get(sessionId)?.values().next().value?.sand3d
 if (open) open()
 else pendingGenerator.add(sessionId)
}

/** 只保存原生场景标签挂载前的打开请求。文件清单及作业由工作台持有。 */
export function requestReconstruction(sessionId:string, files:File[], reveal:()=>void) {
 if (!sessionId) return
 reveal()
 const receive = receivers.get(sessionId)?.values().next().value
 pendingGenerator.delete(sessionId)
 if (receive) receive.reconstruction(files)
 else pending.set(sessionId,[...(pending.get(sessionId)??[]),...files])
}

export function clearReconstructionRequests(){
 pendingGenerator.clear()
 pending.clear()
 receivers.clear()
}

export function useReconstructionEntry(sessionId:string|undefined, onOpen:Receive, visible=true, openGenerator?:()=>void) {
 const latest=useRef({onOpen,openGenerator})
 useLayoutEffect(()=>{latest.current={onOpen,openGenerator}})
 useLayoutEffect(()=>{
  if (!sessionId || !visible) return
  const set=receivers.get(sessionId)??new Set<Entry>()
  const receive:Entry={reconstruction:files=>latest.current.onOpen(files),sand3d:()=>latest.current.openGenerator?.()}
  set.add(receive)
  receivers.set(sessionId,set)
  const files=pending.get(sessionId)
  if (files) {
   pending.delete(sessionId)
   receive.reconstruction(files)
  }
  if (pendingGenerator.delete(sessionId)) receive.sand3d?.()
  return ()=>{
   set.delete(receive)
   if (!set.size) receivers.delete(sessionId)
  }
 },[sessionId,visible])
}

export function reconstructionCandidate(files:readonly File[]) {
 const media=(file:File,kind:string)=>!file.type || file.type==='application/octet-stream' || file.type.startsWith(kind+'/')
 return files.length===1
  ? media(files[0]!,'video') && /\.(mp4|mov|mkv|webm)$/i.test(files[0]!.name)
  : files.length>1 && files.every(file=>media(file,'image') && /\.(jpe?g|png|webp)$/i.test(file.name))
}

type Props={sessionId:string;open:(files:File[])=>void;tr:(zh:string,en:string)=>string}
/** 通过原生 overlay 插槽找到本会话的输入框。原生附件是 single 插槽，保持它及其上传校验不变。 */
export function ReconstructionDrop({sessionId,open,tr}:Props) {
 const anchor=useRef<HTMLSpanElement>(null)
 const dialog=useRef<HTMLDialogElement>(null)
 const [choice,setChoice]=useState<{files:File[];picker:HTMLInputElement;list:FileList}>()
 const [error,setError]=useState(false)
 useLayoutEffect(()=>{
  const card=anchor.current?.closest<HTMLElement>('[data-composer-card]')
  const modal=dialog.current
  if (!card || !modal || !modal.showModal || typeof DataTransfer==='undefined') return
  // 没有会话模型时，DSH 会在 document 上把附件拖放标成 none。
  // 仅在当前输入框内为本地照片和视频恢复复制光标，上传权限仍由原生控件决定。
  const win=card.ownerDocument.defaultView
  const over=(event:DragEvent)=>{
   const data=event.dataTransfer
   if(!data || !event.composedPath().includes(card) || card.dataset.composerSession!==sessionId ||
      card.ownerDocument.querySelector('[role="dialog"][aria-modal="true"]'))return
   const items=Array.from(data.items)
   if(!items.length || !items.every(i=>i.kind==='file'&&(!i.type||i.type==='application/octet-stream'||/^(image|video)\//.test(i.type))))return
   event.preventDefault()
   data.dropEffect='copy'
  }
  const drop=(event:DragEvent)=>{
   const data=event.dataTransfer
   if (!data || event.defaultPrevented || card.dataset.composerSession!==sessionId ||
       card.ownerDocument.querySelector('[role="dialog"][aria-modal="true"]')) return
   const files=Array.from(data.files)
   const picker=card.querySelector<HTMLInputElement>('input[type=file][multiple][hidden]:not([accept])')
   if (!picker) return
   if (!reconstructionCandidate(files) && !(picker.disabled && files.length===1 && /\.(jpe?g|png|webp)$/i.test(files[0]!.name))) return
   if (Array.from(data.items).some(i=>i.webkitGetAsEntry?.()?.isDirectory)) return
   // 拖放结束后浏览器会清空原 FileList。无法保留文件时让原生 drop 原样处理。
   let list:FileList
   try {
    const transfer=new DataTransfer()
    for (const file of files) transfer.items.add(file)
    list=transfer.files
    if (list.length!==files.length) return
    modal.showModal()
   } catch { return }
   // 同步显示模态框，让 DSH 的 document drop 守卫清除原生拖放遮罩，避免重复添加附件。
   modal.setAttribute('aria-modal','true')
   event.preventDefault()
   setError(false)
   setChoice({files,picker,list})
  }
  win?.addEventListener('dragover',over)
  card.addEventListener('drop',drop,true)
  return ()=>{
   win?.removeEventListener('dragover',over)
   card.removeEventListener('drop',drop,true)
   if (modal.open) modal.close()
   modal.removeAttribute('aria-modal')
  }
 },[sessionId])
 const close=()=>{
  dialog.current?.removeAttribute('aria-modal')
  dialog.current?.close()
  setChoice(undefined)
 }
 function attach(){
  if (!choice) return
  const {picker,list}=choice
  if (!picker.isConnected || picker.disabled || picker.closest<HTMLElement>('[data-composer-card]')?.dataset.composerSession!==sessionId) return setError(true)
  try {
   picker.files=list
   picker.dispatchEvent(new Event('change',{bubbles:true}))
   close()
  } catch { setError(true) }
 }
 return <><span ref={anchor} hidden/>{typeof document!=='undefined'&&createPortal(
  <dialog className="lya-reconstruction-choice" ref={dialog} role="dialog" aria-label={tr('选择素材用途','Choose where to add files')} onCancel={close}
   style={{background:'var(--dsw-alias-bg-base,Canvas)',color:'var(--dsw-alias-label-primary,CanvasText)',border:'1px solid var(--dsw-alias-border-l3,GrayText)',borderRadius:12,padding:18,maxWidth:'min(92vw,400px)'}}>
   <style>{`
    .lya-reconstruction-choice::backdrop{background:rgba(0,0,0,.28)}
    .lya-reconstruction-choice p{margin:8px 0 16px;font-size:13px}
    .lya-reconstruction-choice button{font:inherit;font-size:13px;padding:7px 10px;border:1px solid var(--dsw-alias-border-l3,GrayText);background:transparent;color:inherit;border-radius:8px;cursor:pointer}
    .lya-reconstruction-choice button:hover{background:color-mix(in srgb,currentColor 8%,transparent)}
    .lya-reconstruction-choice button:focus-visible{outline:2px solid var(--dsw-alias-link,Highlight);outline-offset:1px}
   `}</style>
   <strong>{tr('选择素材用途','Choose where to add files')}</strong>
   <p>{choice?.files.length===1&&/\.(mp4|mov|mkv|webm)$/i.test(choice.files[0]!.name)?tr('已选 1 段视频', '1 video selected'):tr('已选 '+(choice?.files.length??0)+' 张照片',(choice?.files.length??0)+' photos selected')}</p>
   {error&&<p role="alert">{tr('暂时无法添加附件，请稍后重试。','Attachments unavailable. Please retry.')}</p>}
   <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
    {choice&&!choice.picker.disabled&&<button type="button" onClick={attach}>{tr('添加到消息','Attach to message')}</button>}
    <button type="button" onClick={()=>{if(choice){close();open(choice.files)}}}>{tr('用于 3DGS 重建','Use for 3DGS')}</button>
    <button type="button" onClick={close}>{tr('取消','Cancel')}</button>
   </div>
  </dialog>,document.body)}</>
}
