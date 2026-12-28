import { useEffect, useRef, useState } from 'react'
import { createViewer, type SceneViewer } from '@lyapunov/viewer/client'
import { identityTransform, SCENE_COORDINATES, type ResourceRef } from '../../lyapunov-contracts/src/types.ts'
import { sandDefaults, sandLimits, SAND_PROMPT_LIMIT, validateSandSpec, type SandFormat, type SandSpec } from './sand3d-contract.ts'
import { sand3dStyle } from './sand3d-style.ts'
import type { SandPanelProps } from './use-sand3d.ts'

type Tr = SandPanelProps['tr']
type Dimension = Exclude<keyof SandSpec, 'kind' | 'color'>
const templates = {
  plate: ['安装板', 'Mounting plate'], table: ['桌子', 'Table'],
  door: ['铰链门', 'Hinged door'], box: ['长方体', 'Box'],
} as const
const fields = {
  width: ['宽度', 'Width'], depth: ['深度', 'Depth'], height: ['高度', 'Height'],
  holeDiameter: ['孔径', 'Hole diameter'], holePitch: ['孔中心距', 'Hole spacing'],
} as const
function fieldName(tr: Tr, kind: SandSpec['kind'], key: Dimension) {
  return (kind === 'door' && key === 'depth') || (kind === 'plate' && key === 'height')
    ? tr('厚度', 'Thickness') : tr(fields[key][0], fields[key][1])
}

function invalidSpec(spec: SandSpec, tr: Tr) {
  try { validateSandSpec(spec) }
  catch (error) {
    const zh = error instanceof Error ? error.message : String(error)
    for (const [key, limit] of Object.entries(sandLimits[spec.kind])) {
      const dim = key as Dimension
      const value = spec[dim]
      if (value == null || !Number.isFinite(value) || value < limit[0] || value > limit[1])
        return fieldName(tr, spec.kind, dim) + tr('范围为 ', ' must be ') + limit.join('–') + ' mm'
    }
    return tr(zh, 'Leave at least 2 mm between each hole and the edge.')
  }
}

// 复用产品 Viewer，展示本次任务返回的 GLB 原件。只读预览不改变场景、物理世界或选中实体。
function AssetPreview({ url, runId, tr }: { url: string; runId: string; tr: Tr }) {
  const container = useRef<HTMLDivElement>(null)
  const viewer = useRef<SceneViewer | null>(null)
  const translate = useRef(tr)
  translate.current = tr
  const [attempt, setAttempt] = useState(0)
  const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [error, setError] = useState('')
  useEffect(() => {
    const host = container.current
    if (!host) return
    let removed = false
    setPhase('loading')
    setError('')
    const failure = (cause: unknown) => {
      if (removed) return
      setError(cause instanceof Error ? cause.message : String(cause))
      setPhase('failed')
    }
    async function open(node: HTMLDivElement) {
      const instance = createViewer({
        container: node, resolveResource: () => url, onError: failure,
        translate: (zh, en) => translate.current(zh, en),
      })
      viewer.current = instance
      instance.setNavigationMode('orbit', false)
      instance.setDisplaySettings({ grid: false, axes: false, background: '#273441' })
      const representation = { uri: 'sand3d.glb', mimeType: 'model/gltf-binary', role: 'visual' }
      const ref: ResourceRef = {
        resourceId: runId, version: 1, original: representation, representations: [representation],
        source: { units: 'm', metersPerUnit: 1, upAxis: 'Y', handedness: 'right' },
      }
      await instance.setScene({
        sceneId: 'sand3d-preview', coordinates: SCENE_COORDINATES, revision: 1,
        entities: [{ entityId: runId, transform: identityTransform(), resources: [ref], name: 'sand3d',
          components: { visual: { kind: 'mesh', sourceTransformApplied: false } } }],
      })
      if (removed) return
      instance.focus(runId)
      setPhase(previous => previous === 'failed' ? previous : 'ready')
    }
    void open(host).catch(failure)
    return () => {
      removed = true
      viewer.current?.dispose()
      viewer.current = null
    }
  }, [url, runId, attempt])
  return <>
    <div className="sand-line">
      <strong>{tr('生成结果', 'Generated asset')}</strong>
      {phase === 'ready' && <button type="button" onClick={() => viewer.current?.focus(runId)}>{tr('回到模型', 'Frame model')}</button>}
    </div>
    <div ref={container} role="group" aria-label={tr('GLB 只读预览', 'Read-only GLB preview')}
      className="sand-view" data-testid="sand3d-viewer" data-phase={phase} />
    {phase === 'loading' && <div role="status">{tr('正在加载预览…', 'Loading preview…')}</div>}
    {phase === 'failed' && <div role="alert">{tr('预览失败，仍可下载原件。', 'Preview failed. Downloads are still available. ')}{error}
      <button type="button" onClick={() => setAttempt(v => v + 1)}>{tr('重试预览', 'Retry preview')}</button>
    </div>}
  </>
}

export function Sand3DPanel(props: SandPanelProps) {
  const { tr, spec, prompt, readOnly, view, checking, active, stopping, warning,
    onPrompt, onEdit, onRefresh, onStart, onCancel, fileURL } = props
  const { phase, route, installed, modelReady, progress, runId, result } = view
  const locked = readOnly || checking || active || stopping
  const unavailable = locked || !!warning
  const limits = sandLimits[spec.kind]
  const invalid = invalidSpec(spec, tr)
  const output = useRef<HTMLElement>(null)
  const task = useRef<HTMLElement>(null)
  const status = {
    idle: '', drafting: tr('正在生成参数…', 'Drafting parameters…'),
    drafted: tr('已填入参数，请核对后再建模。', 'Review the draft before generating the model.'),
    installing: tr('正在安装 sand3d…', 'Installing sand3d…'), generating: tr('正在生成模型…', 'Building asset…'),
    done: tr('模型已生成，尚未导入。', 'Generated. Not yet imported.'),
    importing: tr('正在导入素材库…', 'Importing into assets…'),
    imported: tr('已导入素材库。', 'Added to assets.'),
    failed: tr('操作未完成。', 'Operation failed.'), cancelled: tr('任务已取消。', 'Task cancelled.'),
  }[phase]
  useEffect(() => { void onRefresh() }, [onRefresh])
  useEffect(() => {
    if (phase === 'done') output.current?.scrollIntoView?.({ block: 'nearest' })
    else if (active || warning || view.error) task.current?.scrollIntoView?.({ block: 'nearest' })
  }, [phase, runId, active, warning, view.error])
  const label = (key: Dimension) => fieldName(tr, spec.kind, key)
  const formats: SandFormat[] = ['glb', 'usda', 'zip']
  return <div className="lya-sand3d" data-testid="sand3d-panel">
    <style>{sand3dStyle}</style>
    {readOnly && <div className="lya-muted">{tr('请进入可编辑会话后再操作。', 'Open an editable session to make changes.')}</div>}
    <section>
      <div className="sand-line">
        <strong>{tr('描述资产', 'Describe an asset')}</strong>
        <button type="button" onClick={() => void onRefresh()} disabled={checking || stopping || (active && !warning)}
          data-testid="sand3d-refresh">{tr('刷新状态', 'Refresh')}</button>
      </div>
      <textarea rows={3} value={prompt} maxLength={SAND_PROMPT_LIMIT} disabled={locked}
        data-testid="sand3d-prompt" aria-label={tr('资产描述', 'Asset description')}
        placeholder={tr('例如，长 1.2 米、宽 60 厘米、高 75 厘米的棕色桌子', 'A brown table, 1.2 m wide, 60 cm deep and 75 cm high')}
        onChange={event => onPrompt(event.currentTarget.value)} />
      {modelReady === false
        ? <div className="lya-muted">{tr('未选择会话模型。可手动设置参数，或在设置中配置并选择模型后刷新。', 'No session model selected. Enter parameters manually or configure a model in Settings and refresh.')}</div>
        : <div className="lya-muted">
          {route && <div data-testid="sand3d-route">{route}</div>}
          {tr('生成参数时将描述发送给当前会话模型，可能计费。', 'Drafting sends this description to the current session model and may incur charges.')}
        </div>}
      <button type="button" className="sand-outline" disabled={unavailable || modelReady === false || !prompt.trim()}
        onClick={() => void onStart('draft')} data-testid="sand3d-draft">{tr('用会话模型生成参数', 'Draft with session model')}</button>
    </section>
    <section>
      <div className="sand-line"><strong>{tr('模板与尺寸', 'Template and size')}</strong><span className="lya-muted">{tr('毫米', 'Millimetres')} · mm</span></div>
      <select aria-label={tr('资产模板', 'Asset template')} data-testid="sand3d-kind" value={spec.kind} disabled={locked}
        onChange={event => onEdit({ ...sandDefaults[event.currentTarget.value as SandSpec['kind']] })}>
        {(Object.keys(templates) as SandSpec['kind'][]).map(kind =>
          <option key={kind} value={kind}>{tr(templates[kind][0], templates[kind][1])}</option>)}
      </select>
      {spec.kind === 'door' && <div className="lya-muted">{tr('以下为门扇尺寸，建模时会加上门框。', 'Enter the door leaf dimensions. A frame will be added.')}</div>}
      <div className="sand-fields">
        {(Object.keys(limits) as Dimension[]).map(key => {
          const [min, max] = limits[key]!
          const value = spec[key]
          return <label key={key}>{label(key)}
            <input type="number" required min={min} max={max} step="any" disabled={locked}
              data-testid={'sand3d-' + key} aria-label={label(key) + ' (mm)'} title={min + '–' + max + ' mm'}
              value={Number.isFinite(value) ? value : ''}
              onChange={event => onEdit({ ...spec, [key]: event.currentTarget.valueAsNumber })} />
          </label>
        })}
        <label>{tr('颜色', 'Colour')}
          <span className="sand-colour">
            <input type="color" value={spec.color} disabled={locked} aria-label={tr('颜色', 'Colour')}
              onChange={event => onEdit({ ...spec, color: event.currentTarget.value })} />
            <span>{spec.color.toUpperCase()}</span>
          </span>
        </label>
      </div>
      {invalid && <div role="alert">{invalid}</div>}
      <button type="button" className="sand-reset" disabled={locked} onClick={() => onEdit({ ...sandDefaults[spec.kind] })}>
        {tr('恢复模板默认值', 'Reset template values')}
      </button>
    </section>
    <section ref={task}>
      <div className="sand-line"><strong>sand3d</strong><span className="lya-muted">
        {checking ? tr('检查中…', 'Checking…') : installed ? tr('已安装', 'Installed') : tr('尚未安装', 'Not installed')}
      </span></div>
      {!installed && !active && !checking &&
        <div className="lya-muted">{tr('首次建模需下载 sand3d 和 Blender Python 运行环境。', 'Install sand3d and the Blender Python runtime before building the first asset.')}</div>}
      {(status || view.detail) && !warning && <div role="status">
        {stopping ? tr('已请求取消，等待任务结束…', 'Cancellation requested. Waiting for the task to stop…') : status}
        {view.detail && (phase === 'installing' || phase === 'idle') && <div className="lya-muted">{view.detail}</div>}
      </div>}
      {(warning || view.error) && <div role="alert">{warning || view.error}</div>}
      {active && !warning && <progress max={1} aria-label={status}
        value={progress != null && Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : undefined} />}
      {active && phase !== 'importing' &&
        <button type="button" className="lya-stop" disabled={readOnly || checking || stopping} data-testid="sand3d-cancel" onClick={onCancel}>
          {tr('取消任务', 'Cancel task')}
        </button>}
      {warning && <button type="button" className="sand-outline" disabled={checking || stopping}
        onClick={() => void onRefresh()}>{tr('重新检查任务', 'Check task again')}</button>}
      {!active && !warning && !checking && (!installed
        ? <button type="button" className="lya-primary" disabled={unavailable} data-testid="sand3d-install"
          onClick={() => void onStart('install')}>{tr('下载并安装 sand3d', 'Download and install sand3d')}</button>
        : !result && <button type="button" className="lya-primary" disabled={unavailable || !!invalid}
          data-testid="sand3d-generate" onClick={() => void onStart('generate')}>{tr('生成模型', 'Generate asset')}</button>)}
    </section>
    {runId && result && (phase === 'done' || phase === 'imported') && <section ref={output}>
      <AssetPreview key={runId} url={fileURL('glb')} runId={runId} tr={tr} />
      <div>{tr('外形尺寸', 'Bounds')}　{result.boundsMm.map(v => Number(v.toFixed(2))).join(' × ')} mm</div>
      <div className="lya-muted">{result.vertices.toLocaleString()} {tr('顶点', 'vertices')} · {result.faces.toLocaleString()} {tr('面', 'faces')} · {(result.bytes / 1024).toFixed(1)} KiB</div>
      <div className="sand-files">
        {formats.filter(format => result.formats.includes(format)).map(format =>
          <a key={format} href={fileURL(format)} download={'sand3d.' + format}>
            {format === 'zip' ? 'URDF + OBJ (.zip)' : format.toUpperCase()}
          </a>)}
      </div>
      <div className="lya-muted">{tr('导入 GLB 后可放置模型。仿真前请补齐碰撞、质量和惯量。', 'Place the GLB after import. Configure collisions, mass and inertia before simulation.')}</div>
      {view.asset && <div>{tr('资源', 'Asset')} {view.asset.resourceId} · v{view.asset.version}</div>}
      {phase === 'done' && <button type="button" className="lya-primary" data-testid="sand3d-import" disabled={unavailable}
        onClick={() => void onStart('import')}>{tr('导入素材库', 'Import into assets')}</button>}
    </section>}
  </div>
}
