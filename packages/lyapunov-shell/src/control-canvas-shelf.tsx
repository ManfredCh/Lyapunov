import { skillPresets, skillTitle } from './control-canvas-skills.ts'
import type { CanvasConfig, CanvasKind, CanvasRobot, CanvasTranslate } from '../../robot-workflows/src/control-canvas.ts'
import { G1_TEMPLATES } from '../../robot-workflows/src/g1-templates.ts'
import { WorkbenchIcon, type WorkbenchIconId } from './vendor/tabler/icons.tsx'

interface ShelfProps {
  robots: CanvasRobot[]
  onAdd: (kind: CanvasKind, config?: CanvasConfig) => void
  onTemplate: (id: string) => void
  tr: CanvasTranslate
  readOnly: boolean
  activeTemplate?: string
}

const shelfStyle = `
.lya-control-shelf {
  min-width:0; min-height:0; height:100%; box-sizing:border-box; padding:10px 8px;
  overflow:auto; overscroll-behavior:contain; scrollbar-width:thin; overflow-wrap:anywhere;
  font-size:12px; line-height:1.45; color:var(--lya-text,inherit);
  --shelf-muted:var(--lya-muted,color-mix(in srgb,currentColor 78%,transparent));
  --shelf-line:var(--lya-line,color-mix(in srgb,currentColor 14%,transparent));
  --shelf-accent:var(--lya-accent,Highlight);
}
.lya-control-shelf h3 {margin:0 6px 4px; font:inherit; font-weight:600}
.lya-control-shelf h3:not(:first-of-type) {border-top:1px solid var(--shelf-line); margin-top:8px; padding-top:10px}
.lya-control-shelf p {margin:0 6px 6px; color:var(--shelf-muted)}
.lya-control-shelf button[data-kind], .lya-control-shelf button[data-template] {
  display:grid; align-items:center; grid-template-columns:auto minmax(0,1fr) auto;
  width:100%; height:auto; min-height:32px; gap:2px 7px; padding:6px; margin:2px 0;
  border:1px solid transparent; border-radius:var(--lya-r-sm,5px); background:transparent;
  text-align:start; white-space:normal; font:inherit; color:inherit; cursor:pointer;
}
.lya-control-shelf button[data-template] {grid-template-columns:minmax(0,1fr) auto}
.lya-control-shelf button[draggable=true] {cursor:grab}
.lya-control-shelf button[draggable=true]:active {cursor:grabbing}
.lya-control-shelf button:enabled:hover {background:var(--lya-hover,color-mix(in srgb,currentColor 7%,transparent))}
.lya-control-shelf button[aria-current=true] {
  border-color:var(--shelf-accent); background:var(--lya-accent-soft,color-mix(in srgb,var(--shelf-accent) 10%,transparent));
}
.lya-control-shelf button:focus-visible {outline:2px solid var(--shelf-accent); outline-offset:-2px}
.lya-control-shelf button:disabled {cursor:not-allowed; opacity:.68}
.lya-control-shelf button > svg, .lya-control-shelf small {color:var(--shelf-muted)}
.lya-control-shelf small {font-size:11px; line-height:1.45}
.lya-control-shelf strong {font-weight:600}
.lya-control-shelf [data-kind] small {display:block}
.lya-control-shelf [data-template] small {grid-column:1 / -1}
.lya-control-shelf time {white-space:nowrap; font-variant-numeric:tabular-nums; color:var(--shelf-muted)}
`

export function ControlCanvasShelf({ robots, onAdd, onTemplate, tr, readOnly, activeTemplate }: ShelfProps) {
  function item(kind: CanvasKind, icon: WorkbenchIconId, label: string, detail: string, config?: CanvasConfig) {
    return <button type="button" key={kind === 's1' ? 's1-' + config?.preset : config?.entityId || kind} data-kind={kind} data-skill={kind === 's1' ? config?.preset : undefined} disabled={readOnly}
      draggable={!readOnly} onClick={() => onAdd(kind, config)}
      onDragStart={event => {
        if (readOnly) return event.preventDefault()
        event.dataTransfer.effectAllowed = 'copy'
        event.dataTransfer.setData('application/x-lyapunov-control-node', JSON.stringify({ kind, config }))
      }}>
      <WorkbenchIcon id={icon} size={16} />
      <span><strong>{label}</strong>{kind === 'robot' ? <small title={detail}>{detail.startsWith('entity_')?'#'+detail.slice(7,15):detail}</small> : <> · {detail}</>}</span>
      <span aria-hidden="true">+</span>
    </button>
  }

  return <aside className="lya-control-shelf" aria-label={tr('画布组件与模板', 'Canvas components and templates')}>
    <style>{shelfStyle}</style>
    <h3>{tr('机器人', 'Robots')}</h3>
    <p>{readOnly ? tr('画布只读，无法添加组件或载入模板。', 'Read-only canvas. Adding nodes and loading templates are disabled.')
      : tr('点击或拖到画布添加', 'Click or drag onto the canvas')}</p>
    {robots.length ? robots.map(({ name, entityId, robot }) =>
      item('robot', 'robot', name || robot || tr('机器人', 'Robot'), entityId, { entityId, robot }))
      : item('robot', 'robot', 'Unitree G1', tr('暂无实例，待绑定', 'No instance · unbound'), { robot: 'unitree_g1', entityId: '' })}
    <h3>{tr('控制组件', 'Control components')}</h3>
    {item('s2', 'engine', 'S2', tr('决策', 'Decision'))}
    {item('s0', 'terminal', 'S0', tr('连续控制', 'Continuous control'))}
    {item('policy', 'deliverable', 'Policy', tr('动作策略', 'Motion policy'))}
    {item('vla', 'camera', 'VLA', tr('视觉语言动作', 'Vision-language-action'))}
    {item('wam', 'environment', 'WAM', tr('世界动作模型', 'World action model'))}
    <h3>{tr('S1 · 技能编排', 'S1 · Skill sequence')}</h3>
    <p>{tr('拖到技能后或 S0 前，按连线顺序执行。', 'Drop after a skill or before S0. Links set the order.')}</p>
    {skillPresets.map(preset => item('s1', 'deliverable', 'S1', skillTitle(preset, tr), { preset }))}
    <h3>{tr('G1 动作模板', 'G1 motion templates')}</h3>
    {G1_TEMPLATES.map(({ id, title, titleEn, description, descriptionEn, canvas }) => {
      const seconds = canvas.nodes.reduce((total, { kind, config }) => kind === 's0'
        ? total + (config.commands ?? []).reduce((sum, cmd) => sum + cmd.seconds, 0) * (config.repeat ?? 1)
        : total, 0)
      return <button type="button" key={id} data-template={id} disabled={readOnly}
        aria-current={id === activeTemplate} onClick={() => onTemplate(id)}>
        <strong>{id === activeTemplate && <span aria-hidden="true">✓ </span>}{tr(title, titleEn)}</strong>
        <time dateTime={`PT${seconds.toFixed(1)}S`}>{Number(seconds.toFixed(1))} s</time>
        <small>{tr(description, descriptionEn)}</small>
      </button>
    })}
  </aside>
}
