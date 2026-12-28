import { useEffect, useRef, useState } from 'react'
import { reconstructionStyle } from './reconstruction-style.ts'

export type ReconstructionOptions = {
  maxFrames: number
  maxWidth: number
  fps: number
  steps: number
  mode: 'sequential' | 'incremental' | 'unordered'
}

export type ReconstructionState = {
  engine: string
  installed: boolean
  files: File[]
  phase: 'idle' | 'checking' | 'installing' | 'uploading' | 'running' | 'failed' | 'done' | 'cancelled' | 'importing' | 'imported'
  /** 仅在有实测比例时传入，范围 0..1。 */
  progress?: number
  detail?: string
  error?: string
  result?: { cameras: number; frames?: number; points: number; gaussians: number; bytes: number; cameraSeconds?: number; trainingSeconds?: number }
}

type Props = {
  tr: (zh: string, en: string) => string
  state: ReconstructionState
  /** 仅传本次追加的文件，权威清单由工作台持有。 */
  onFiles: (files: File[]) => void
  onRemove: (index: number) => void
  onClear: () => void
  onInstall: () => void
  onRun: (options: ReconstructionOptions) => void
  onCancel: () => void
  onImport: () => void
  onRefresh: () => void
  readOnly: boolean
}

const quick = { maxFrames: 128, maxWidth: 640, fps: 6, steps: 1500 }
const long = { maxFrames: 1024, maxWidth: 1280, fps: 4, steps: 7000 }
const pageSize = 12
const video = (file: File) => /\.(mp4|mov|mkv|webm)$/i.test(file.name)
const photo = (file: File) => /\.(jpe?g|png|webp)$/i.test(file.name)

function size(bytes: number) {
  const unit = Math.min(3, Math.floor(Math.log2(Math.max(bytes, 1)) / 10))
  return (bytes / 1024 ** unit).toFixed(unit ? 1 : 0) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][unit]
}

function inputError(files: File[], tr: Props['tr']) {
  const bad = files.find(file => !photo(file) && !video(file))
  if (bad) return tr('格式不支持，请重新选择','Unsupported file. Choose again') + ' · ' + bad.name
  const empty = files.find(file => !file.size)
  if (empty) return tr('请移除空文件','Remove empty file') + ' · ' + empty.name
  if (files.some(video) && files.length > 1)
    return tr('请选择一组照片或一个视频。更换类型前请清空素材。','Select photos or one video. Clear the list before switching types.')
}

// 每页仅挂载少量本地预览，换页、替换、移除及退出时释放。
function Preview({ file, onDuration }: { file: File; onDuration: (seconds: number) => void }) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    if (!window.URL.createObjectURL) return
    const src = window.URL.createObjectURL(file)
    setUrl(src)
    return () => window.URL.revokeObjectURL(src)
  }, [file])
  if (!url) return <span />
  return video(file)
    ? <video muted playsInline preload="metadata" src={url} aria-hidden="true"
        onLoadedMetadata={event => onDuration(event.currentTarget.duration)} />
    : <img alt="" src={url} loading="lazy" decoding="async" draggable={false} />
}

export function ReconstructionPanel(props: Props) {
  const { state, tr, readOnly } = props
  const { files, installed, phase, progress, result } = state
  const [options, setOptions] = useState<ReconstructionOptions>({ ...quick, mode: 'sequential' })
  const [issue, setIssue] = useState<string>()
  const [drag, setDrag] = useState(false)
  const [page, setPage] = useState(0)
  const picker = useRef<HTMLInputElement>(null)
  const canCancel = ['uploading', 'running', 'installing'].includes(phase)
  const busy = canCancel || phase === 'checking' || phase === 'importing'
  const locked = readOnly || busy
  const isVideo = files.some(video)
  const [duration, setDuration] = useState(0)
  useEffect(() => setDuration(0), [files[0]])
  const pages = Math.ceil(files.length / pageSize)
  const current = Math.max(0, Math.min(page, pages - 1))
  const offset = current * pageSize
  const fields = [
    ['maxFrames', tr('帧数上限','Frame limit'), 8, options.mode==='unordered'?300:4096],
    ['maxWidth', tr('最大宽度 (px)','Max width (px)'), 320, 2048],
    ['fps', tr('视频抽帧 (fps)','Video sampling (fps)'), 0.1, 10],
    ['steps', tr('训练步数','Training steps'), 100, 30000],
  ] as const
  const invalid = fields.find(([key,, min, max]) => {
    const value = options[key]
    return !(value >= min && value <= max) || (key !== 'fps' && !Number.isInteger(value))
  })
  const reason = inputError(files, tr) || (!isVideo && files.length < 8
    ? tr('请选择至少 8 张有重叠视野的照片或一个视频。','Select at least 8 overlapping photos or one video.')
    : undefined)
  const stage = {
    idle: '', checking: tr('正在检查引擎','Checking engine'), installing: tr('正在下载并安装引擎','Downloading and installing engine'),
    uploading: tr('正在上传素材','Uploading media'), running: tr('正在重建','Reconstructing'),
    failed: tr('操作失败','Operation failed'), done: tr('重建完成','Reconstruction complete'),
    cancelled: tr('已取消','Cancelled'), importing: tr('正在导入素材库','Importing into assets'),
    imported: tr('已加入素材库，可在场景中放置','Saved in assets. Ready for placement.'),
  }[phase]

  function add(batch: File[]) {
    if (locked || !batch.length) return
    const error = inputError([...files, ...batch], tr)
    setIssue(error)
    if (error) return
    setPage(Math.floor(files.length / pageSize))
    props.onFiles(batch)
  }

  return <div className="lya-recon" data-drag={drag || undefined}
    onDragOver={event => {
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = locked ? 'none' : 'copy'
      setDrag(!locked)
    }}
    onDragEnter={event => { event.preventDefault(); event.stopPropagation() }}
    onDragLeave={event => {
      event.stopPropagation()
      if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDrag(false)
    }}
    onDrop={event => {
      event.preventDefault()
      event.stopPropagation()
      setDrag(false)
      add(Array.from(event.dataTransfer.files))
    }}>
    <style>{reconstructionStyle}</style>
    <section>
      <div className="rc-line">
        <strong>{tr('重建素材','Source media')}</strong>
        {files.length > 0 && <button type="button" disabled={locked} onClick={() => {
          setIssue(undefined); setPage(0); props.onClear()
        }}>{tr('清空列表','Clear list')}</button>}
      </div>
      {readOnly && <div role="status">{tr('只读工作区，无法修改素材或运行任务。','Read-only workspace. Editing and jobs are disabled.')}</div>}
      <input hidden type="file" multiple ref={picker} disabled={locked} accept=".jpg,.jpeg,.png,.webp,.mp4,.mov,.mkv,.webm"
        onChange={event => {
          const batch = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          add(batch)
        }} />
      {!isVideo && <button type="button" className="rc-drop" disabled={locked} onClick={() => picker.current?.click()}>
        <strong>{files.length ? tr('追加照片','Add photos') : tr('拖入或选择照片 / 视频','Drop or select photos / video')}</strong>
        <span className="lya-muted">JPG · PNG · WebP{!files.length && ' / MP4 · MOV · MKV · WebM'}</span>
      </button>}
      {issue && <div role="alert">{issue}</div>}
      {files.length > 0 && <>
        <div className="rc-line">
          <strong>{isVideo ? tr('1 个视频','1 video') : tr(files.length + ' 张照片',files.length + ' photos')}</strong>
          <span className="lya-muted">{size(files.reduce((sum, file) => sum + file.size, 0))}</span>
        </div>
        <div className="rc-files" key={current}>
          {files.slice(offset, offset + pageSize).map((file, i) => <div className="rc-file" key={offset+i+':'+file.name}>
            <Preview file={file} onDuration={setDuration} />
            <div><bdi className="rc-name" title={file.name}>{file.name}</bdi><span className="lya-muted">{size(file.size)}</span></div>
            <button type="button" disabled={locked} aria-label={tr('移除 ','Remove ') + file.name}
              onClick={() => { setIssue(undefined); props.onRemove(offset + i) }}>×</button>
          </div>)}
        </div>
        {pages > 1 && <div className="rc-line">
          <button type="button" disabled={!current} onClick={() => setPage(current-1)}>{tr('上一页','Previous')}</button>
          {current+1} / {pages}
          <button type="button" disabled={current+1 >= pages} onClick={() => setPage(current+1)}>{tr('下一页','Next')}</button>
        </div>}
      </>}
      {reason && <div className="lya-muted">{reason}</div>}
    </section>
    <section>
      <strong>{tr('重建参数','Reconstruction settings')}</strong>
      <div className="rc-presets">
        {[quick, long].map(preset => <button key={preset.maxFrames} type="button" disabled={locked}
          aria-pressed={fields.every(([key]) => options[key] === preset[key])}
          onClick={() => setOptions({ ...options, ...preset, mode:preset===long?'sequential':options.mode })}>
          {preset === quick ? tr('快速预览','Quick preview') : tr('长序列','Long sequence')}
        </button>)}
      </div>
      <div className="lya-muted">{fields.filter(([key]) => key !== 'fps' || isVideo).map(([key, label]) => label + ' ' + (Number.isFinite(options[key]) ? options[key] : '—')).join(' · ')}</div>
      {isVideo && !invalid && Number.isFinite(duration) && duration * options.fps > options.maxFrames &&
        <div className="rc-sampling" role="status">{tr(
          '按当前帧数上限，全片平均采样间隔约为 ' + (duration / options.maxFrames).toFixed(2) + ' 秒。可提高帧数上限或分段处理。',
          'At this limit, samples are about ' + (duration / options.maxFrames).toFixed(2) + ' seconds apart. Raise the limit or process shorter clips.',
        )}</div>}
      {(isVideo || files.length > quick.maxFrames) && <div className="lya-muted">{tr(
        '长序列请保持相邻视角重叠。只导出最大连通模型，完成后请核对已注册视角和路线覆盖。',
        'Keep neighboring views overlapping. Only the largest connected model is exported. Check registered views and route coverage when done.',
      )}</div>}
      <details>
        <summary>{tr('精细参数','Advanced settings')}</summary>
        <label>{tr('匹配方式','Matching')}
          <select disabled={locked} value={options.mode} onChange={event => setOptions(event.target.value === 'unordered'
            ? { ...options, mode:'unordered',maxFrames:Math.min(300,options.maxFrames) }
            : { ...options,mode:event.target.value==='incremental'?'incremental':'sequential' })}>
            <option value="sequential">{tr('按顺序 · 自动','Sequential · Auto')}</option>
            <option value="incremental">{tr('按顺序 · 强制增量','Sequential · Incremental')}</option>
            <option value="unordered">{tr('无序','Unordered')}</option>
          </select>
          {options.mode==='incremental'&&<small>{tr('按序逐步配准，适合复核长序列中的漂移。','Register views incrementally to check for drift in long captures.')}</small>}
          {options.mode==='unordered'&&<small>{tr('无序匹配最多采样 300 帧。','Unordered matching samples at most 300 frames.')}</small>}
        </label>
        {fields.map(([key, label, min, max]) => <label key={key}>{label}
          <input type="number" required min={min} max={max} step={key === 'fps' ? 'any' : 1}
            disabled={locked} aria-invalid={invalid?.[0] === key} value={Number.isFinite(options[key]) ? options[key] : ''}
            onChange={event => setOptions({ ...options, [key]: event.target.valueAsNumber })} />
        </label>)}
      </details>
      {invalid && <div role="alert">{invalid[1]} · {invalid[0] === 'fps' ? tr('请输入数值','Enter a number') : tr('请输入整数','Enter an integer')} ({invalid[2]}–{invalid[3]})</div>}
    </section>
    <section>
      <div className="rc-line">
        <strong>{tr('重建引擎','Reconstruction engine')}</strong>
        <button type="button" disabled={busy} onClick={props.onRefresh}>{tr('刷新状态','Refresh status')}</button>
      </div>
      {phase !== 'checking' && <span className="lya-muted">
        {state.engine || 'Brush · COLMAP'} ·{' '}
        {installed ? tr('引擎已安装','Engine installed') : state.error && !state.engine
          ? tr('安装状态未知，请刷新。','Installation status unknown. Refresh to retry.')
          : tr('引擎未安装，按需下载。','Engine not installed. Download on demand.')}
      </span>}
      <div role="status">
        {stage}
        {state.detail && <div className="lya-muted">{state.detail}</div>}
        {canCancel && progress !== undefined && progress >= 0 && progress <= 1 &&
          <progress value={progress} max={1} aria-label={stage} />}
      </div>
      {state.error && <div role="alert">{state.error}</div>}
      {canCancel && <button className="lya-stop" type="button" disabled={readOnly} onClick={props.onCancel}>
        {phase === 'installing' ? tr('取消安装','Cancel installation') : phase === 'uploading' ? tr('取消上传','Cancel upload') : tr('取消重建','Cancel reconstruction')}
      </button>}
      {result && <>
        <dl className="rc-result">
          <div><dt className="lya-muted">{tr('已注册视角','Registered views')}</dt><dd>{result.cameras.toLocaleString()}{result.frames!=null && ' / '+result.frames.toLocaleString()}</dd></div>
          <div><dt className="lya-muted">{tr('点数','Points')}</dt><dd>{result.points.toLocaleString()}</dd></div>
          <div><dt className="lya-muted">{tr('高斯数量','Gaussians')}</dt><dd>{result.gaussians.toLocaleString()}</dd></div>
          <div><dt className="lya-muted">{tr('文件大小','File size')}</dt><dd>{size(result.bytes)}</dd></div>
          {result.cameraSeconds!=null && <div><dt>{tr('相机解算','Camera solve')}</dt><dd>{result.cameraSeconds.toFixed(1)} s</dd></div>}
          {result.trainingSeconds!=null && <div><dt>{tr('训练与导出','Training and export')}</dt><dd>{result.trainingSeconds.toFixed(1)} s</dd></div>}
        </dl>
        {result.frames!=null && result.cameras<result.frames && <div className="lya-muted">{tr('部分视角未配准，仅保留最大连通模型。请检查长序列覆盖范围。','Some views were lost. Only the largest connected model is shown. Check sequence coverage.')}</div>}
        <div className="lya-muted">{tr('3DGS 用于场景显示，不含碰撞几何。','Visual 3DGS only. No collision geometry.')}</div>
        {phase !== 'imported' && <button type="button" className="lya-primary" disabled={locked} onClick={props.onImport}>{tr('导入当前场景','Import into current scene')}</button>}
      </>}
      {!busy && (installed
        ? <button type="button" className={result && phase !== 'imported' ? 'lya-wide' : 'lya-primary'} disabled={locked || !!reason || !!invalid}
            onClick={() => props.onRun({ ...options })}>{result ? tr('重新重建','Run again') : tr('开始重建','Start reconstruction')}</button>
        : <button type="button" className="lya-primary" disabled={locked} onClick={props.onInstall}>{tr('下载并安装引擎','Download and install engine')}</button>)}
    </section>
  </div>
}
