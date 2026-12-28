import { S2ModelSources } from './s2-model-sources.tsx'
import { useRef, useState } from 'react'
import { liveQuery } from './control-canvas-document.ts'
import type {
  CanvasCommand, CanvasConfig, CanvasNode, CanvasRobot, CanvasSource, CanvasTranslate,
} from '../../robot-workflows/src/control-canvas.ts'
import { validateSupervisor } from '../../robot-workflows/src/canvas-supervisor.ts'
import { s1Commands } from '../../robot-workflows/src/canvas-compiler.ts'
import { skillPresets, skillTitle, type SkillPreset } from './control-canvas-skills.ts'
import { DIRECT_MAX_STEPS } from '../../robot-workflows/src/direct-program.ts'

type Props = {
  downloadRegion?: 'zh_CN' | 'en_US'
  node: CanvasNode
  robots: CanvasRobot[]
  onChange: (node: CanvasNode) => void
  onOpen: (page: 'vla' | 'policy') => void
  tr: CanvasTranslate
  readOnly: boolean
}
type EditorProps = {
  config: CanvasConfig
  patch: (values: CanvasConfig) => void
  tr: CanvasTranslate
}

const examples = {
  s2: { speedScale: 0.8, maxSpeed: 0.4, maxYaw: 0.5, headingGain: 0.35 },
  wam: { horizonS: 0.5, maxTravelM: 0.3, maxYawRad: 0.5 },
}
const ruleExample = {
  ...examples.s2,
  rules: [
    { signal: 'tilt', op: 'gt', value: 0.5, action: 'stop' },
    { signal: 'tilt', op: 'gt', value: 0.2, action: 'slow', scale: 0.5 },
  ],
}
const references = {
  miniskydive: ['MiG-NJU/MiniSkydive', 'e8536aedc43d370a8874649cff9f2587ee637e5e'],
  openskydive: ['approximatelabs/OpenSkydive', '2f2d22dba34b67c223f39684430e4adb90030dfb'],
} as const

const styles = `
.lya-inspector{box-sizing:border-box;min-width:0;min-height:0;max-height:100%;overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere;padding:10px;color:var(--lya-text,inherit);font:12px/1.45 var(--lya-font-ui,system-ui);--ci-line:var(--lya-line-3,color-mix(in srgb,currentColor 22%,transparent))}
.lya-inspector *{min-width:0;box-sizing:border-box}
.lya-inspector fieldset,.lya-inspector label,.lya-inspector .ci-step{display:grid;grid-template-columns:minmax(0,1fr);align-content:start;gap:9px;padding:0;margin:0;border:0}
.lya-inspector label{gap:4px;align-items:stretch}
.lya-inspector .ci-step{border-top:1px solid var(--ci-line);padding-top:8px;gap:6px}
.lya-inspector .ci-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
.lya-inspector .ci-row{display:flex;align-items:center;flex-wrap:wrap;gap:5px}
.lya-inspector .ci-row strong{margin-right:auto}
.lya-inspector :is(input,textarea,select,button){font:inherit;color:inherit;border:1px solid var(--ci-line);border-radius:var(--lya-r-sm,6px);padding:4px 6px;min-height:29px;background:var(--lya-bg,Canvas);max-width:100%}
.lya-inspector :is(input,textarea,select){width:100%}
.lya-inspector .ci-enable{display:flex;align-items:center;gap:7px;cursor:pointer}
.lya-inspector .ci-enable input{width:16px;min-height:16px;height:16px;margin:0;accent-color:var(--lya-accent)}
.lya-inspector textarea{resize:vertical;font-family:var(--lya-font-mono,monospace);line-height:1.5}
.lya-inspector button{cursor:pointer;min-width:29px;white-space:normal;background:transparent}
.lya-inspector button:hover:enabled{background:var(--lya-hover,color-mix(in srgb,currentColor 8%,transparent))}
.lya-inspector :is(input,textarea,select,button):disabled{opacity:.65;cursor:not-allowed}
.lya-inspector :is(input,textarea,select,button,a,summary):focus-visible{outline:2px solid var(--lya-accent,Highlight);outline-offset:1px}
.lya-inspector small{font-size:11px;color:var(--lya-muted,inherit)}
.lya-inspector [role=alert]{color:var(--lya-danger,inherit)}
.lya-inspector input:invalid,.lya-inspector input[aria-invalid=true]{border-color:var(--lya-danger,currentColor)}
`

function settingsError(value: string, kind: keyof typeof examples, tr: CanvasTranslate) {
  if (!value.trim()) return tr('参数不能为空。请恢复上次有效配置或填入示例。', 'Enter JSON, restore valid settings or use an example.')
  try {
    if (kind === 's2') validateSupervisor({ source: 'custom', focus: '', settings: value })
    else validateSupervisor(undefined, { source: 'custom', settings: value })
    return ''
  } catch (error) {
    return tr(error instanceof Error ? error.message : '请检查 JSON 参数。',
      'Check JSON keys, values, rule order and length (2048 characters max).')
  }
}

function Settings({ config, patch, tr, kind, previous }: EditorProps & {
  kind: keyof typeof examples
  previous: { current: string | undefined }
}) {
  const [error, setError] = useState('')
  const upload = useRef<HTMLInputElement>(null)
  const request = useRef(0)
  const current = useRef(patch)
  current.current = patch
  const value = config.settings ?? ''
  const invalid = settingsError(value, kind, tr)
  function edit(settings: string) {
    ++request.current
    setError('')
    if (!invalid && value !== settings) previous.current = value
    current.current({ settings })
  }
  async function load(input: HTMLInputElement) {
    const file = input.files?.[0]
    if (!file) return
    const id = ++request.current
    input.value = ''
    if (file.size > 2048) return setError(tr('请选择不超过 2 KB 的 JSON 文件。', 'Choose a JSON file up to 2 KB.'))
    try {
      const text = await file.text()
      if (id !== request.current || input !== upload.current || input.matches(':disabled')) return
      const reason = settingsError(text, kind, tr)
      if (reason) return setError(file.name + ' · ' + reason)
      edit(text)
    } catch {
      if (id === request.current) setError(tr('无法读取文件，请重新选择。', 'Cannot read this file. Choose another.'))
    }
  }
  return <>
    <label>{tr('参数 JSON', 'JSON parameters')}
      <textarea rows={kind === 's2' ? 9 : 6} spellCheck={false} data-testid="canvas-settings" aria-invalid={!!invalid}
        value={value} onChange={e => edit(e.target.value)} />
    </label>
    <div className="ci-row">
      <input hidden ref={upload} data-testid="canvas-settings-file" type="file" accept=".json,application/json"
        onChange={e => void load(e.currentTarget)} />
      <button type="button" data-testid="canvas-import" onClick={() => upload.current?.click()}>{tr('导入 JSON', 'Import JSON')}</button>
      <button type="button" data-testid="canvas-example" onClick={() => edit(JSON.stringify(examples[kind], null, 2))}>
        {tr('填入示例', 'Use example')}
      </button>
      {kind === 's2' && <button type="button" data-testid="canvas-rules-example"
        onClick={() => edit(JSON.stringify(ruleExample, null, 2))}>
        {tr('示例：倾斜时减速或锁停', 'Example: slow or stop on tilt')}
      </button>}
      {previous.current !== undefined && previous.current !== value && <button type="button" data-testid="canvas-settings-restore"
        onClick={() => edit(previous.current!)}>
        {tr('恢复上次有效配置', 'Restore previous valid JSON')}
      </button>}
    </div>
    {error && <small role="alert">{error}</small>}
    {invalid && <small role="alert">{invalid}</small>}
    {kind === 's2' && <>
      <small>{tr('rules 按顺序检查 1–8 条规则，只执行第一条匹配项。示例中倾角超过 0.5 rad 时锁停，超过 0.2 rad 且不超过 0.5 rad 时减半。',
        'The first match in rules (1–8 entries) wins. The example stops above 0.5 rad and halves speed above 0.2 through 0.5 rad.')}</small>
      <details>
        <summary>{tr('规则字段与单位', 'Rule fields and units')}</summary>
        <small>{tr('signal 选择 elapsed 经过时间 (s)、tilt 倾角 (rad)、height 高度 (m) 或 headingError 航向误差 (rad)。op 用 gt 大于或 lt 小于，与数值 value 比较。',
          'Choose signal: elapsed (s), tilt (rad), height (m) or headingError (rad). Compare to numeric value with op gt (greater) or lt (less).')}</small>
        <br />
        <small>{tr('action 选 slow 按 scale 减速、hold 仅本周期指令归零，或 stop 锁停本次运行。只有 slow 使用 scale，取值大于 0 且小于 1，默认 0.5。',
          'Set action to slow (reduce by scale), hold (zero this cycle) or stop (latched for this run). Only slow uses scale (between 0 and 1, exclusive, default 0.5).')}</small>
      </details>
    </>}
  </>
}

function LiveTracking({ config, patch, tr }: EditorProps) {
  const live = config.live
  const previous = useRef(live)
  const previousQuery = useRef('')
  const byName = live?.query !== undefined
  const invalidQuery = byName && !liveQuery.safeParse(live.query).success
  const update = (values: Partial<NonNullable<CanvasConfig['live']>>) => {
    if (live) patch({ live: { ...live, ...values } })
  }
  const invalidArea = live && !(live.targetArea >= .001 && live.targetArea <= .8)
  const invalidInterval = live && (!Number.isInteger(live.interval) || live.interval < 2 || live.interval > 25)
  return <div className="ci-step">
    <label className="ci-enable">
      <input data-testid="canvas-live" type="checkbox" checked={!!live} onChange={e => {
        if (live) previous.current = live
        patch({ live: e.target.checked ? previous.current ?? { camera: '@body', color: 'red', targetArea: .12, interval: 5 } : undefined })
      }} />
      <strong>{tr('S1 视觉跟随', 'S1 visual tracking')}</strong>
    </label>
    {!live && <small>{tr('G1 仿真 · 可跟随指定物体或颜色。', 'G1 simulation · Track a named object or a color.')}</small>}
    {live && <>
      <label>{tr('目标识别', 'Target detection')}
        <select data-testid="canvas-live-mode" value={byName ? 'query' : 'color'} onChange={e => {
          if (live.query !== undefined) previousQuery.current = live.query
          update({ query: e.target.value === 'query' ? previousQuery.current : undefined })
        }}>
          <option value="query">{tr('开放词汇 · 本机模型', 'Open vocabulary · local model')}</option>
          <option value="color">{tr('颜色 · 本地处理', 'Color · on device')}</option>
        </select>
      </label>
      {byName ? <>
        <label>{tr('跟随目标', 'Object to follow')}
          <input data-testid="canvas-live-query" placeholder={tr('例如椅子、水瓶', 'e.g. a chair or a water bottle')}
            value={live.query} aria-invalid={invalidQuery} maxLength={120} onChange={e => update({query: e.target.value})} />
        </label>
        {invalidQuery && <small role="alert">{tr('请输入 1–120 个字符的物体描述，不含控制字符或凭据。', 'Enter an object description of 1–120 characters without control characters or credentials.')}</small>}
        <small>{tr('检查绑定或运行时，允许 S1 将下方机位画面和目标描述发给已开启的本机视觉服务。无法识别时不改用颜色。', 'Checking or running allows S1 to send the camera frames and description to the enabled local vision service. No color fallback.')}</small>
      </> : <label>{tr('目标颜色', 'Target color')}
        <select data-testid="canvas-live-color" value={live.color} onChange={e => update({color: e.target.value as typeof live.color})}>
          <option value="red">{tr('红色', 'Red')}</option>
          <option value="green">{tr('绿色', 'Green')}</option>
          <option value="blue">{tr('蓝色', 'Blue')}</option>
        </select>
        <small>{tr('仅在本地按颜色识别，无需调用模型。', 'Color detection runs locally without a model.')}</small>
      </label>}
      <label>{tr('跟随机位', 'Tracking camera')}
        <input data-testid="canvas-live-camera" placeholder="@body" value={live.camera}
          maxLength={128} aria-invalid={!live.camera.trim()} onChange={e => update({camera: e.target.value})} />
        <small>{tr('使用朝前的机位。@body 随身体朝向，free 仅供测试。', 'Use a forward-facing view. @body follows the body. Use free only for tests.')}</small>
      </label>
      <div className="ci-pair">
        <label>{tr('目标面积比', 'Area ratio')}
          <input data-testid="canvas-live-area" type="number" min={.001} max={.8} step="any"
            aria-invalid={invalidArea} value={Number.isFinite(live.targetArea) ? live.targetArea : ''}
            onChange={e => update({targetArea: e.currentTarget.valueAsNumber})} />
        </label>
        <label>{tr('间隔（周期）', 'Interval (ticks)')}
          <input data-testid="canvas-live-interval" type="number" min={2} max={25} step={1}
            aria-invalid={invalidInterval} value={Number.isFinite(live.interval) ? live.interval : ''}
            onChange={e => update({interval: e.currentTarget.valueAsNumber})} />
        </label>
      </div>
      <small>{tr('面积比 0.001–0.8，0.12 表示画面 12%。每 2–25 个控制周期采样一次。', 'Ratio 0.001–0.8. 0.12 means 12% of the frame. Sample every 2–25 control ticks.')}</small>
      {(!live.camera.trim() || invalidArea || invalidInterval) && <small role="alert">
        {tr('请填写有效机位、面积比和整数采样间隔。', 'Enter a camera, a valid area ratio and a whole interval.')}
      </small>}
      <small>{tr('仅调节前进窗口的速度和转向。丢失目标时保持站立。检查画面后再启动仿真。', 'Adjusts speed and steering in forward windows only. Holds if lost. Check the camera before simulating.')}</small>
    </>}
  </div>
}

function Commands({ config, patch, tr, selectSkill }: EditorProps & { selectSkill?: (id: SkillPreset) => void }) {
  const commands = Array.isArray(config.commands) ? config.commands : []
  const manual = config.program !== undefined
  const [emptyField, setEmptyField] = useState('')
  const windows = useRef<CanvasCommand[]>(commands)
  const script = useRef<string | undefined>(undefined)
  const toCode = (items: CanvasCommand[]) => items.map(c => 'policy(' + [c?.seconds, c?.vx, c?.vy, c?.yaw].join(',') + ')').join('\n')
  function replaceProgram(program: string) {
    script.current = config.program
    patch({ program, commands: undefined })
  }
  function switchMode(mode: string) {
    if (mode === 'custom') {
      const code = toCode(commands)
      const changed = code !== toCode(windows.current)
      windows.current = commands
      patch({ program: changed ? code : script.current ?? code, commands: undefined })
    } else {
      script.current = config.program
      patch({ program: undefined, commands: windows.current })
    }
  }
  function move(i: number, delta: number) {
    const next = commands.slice()
    next.splice(i + delta, 0, ...next.splice(i, 1))
    patch({ commands: next })
  }
  const fields: [keyof CanvasCommand, string][] = [
    ['seconds', tr('时长 (s)', 'Time (s)')], ['vx', tr('前进 (m/s)', 'X (m/s)')],
    ['vy', tr('侧移 (m/s)', 'Y (m/s)')], ['yaw', tr('转向 (rad/s)', 'Yaw (rad/s)')],
  ]
  return <>
    <div className="ci-pair">
      {selectSkill ? <label>{tr('S1 技能', 'S1 skill')}
        <select data-testid="canvas-skill" value={config.preset ?? 'custom'} onChange={e => selectSkill(e.target.value as SkillPreset)}>
          {skillPresets.map(k => <option key={k} value={k}>{skillTitle(k, tr)}</option>)}
        </select>
      </label> : <label>{tr('S0 模式', 'S0 mode')}
        <select data-testid="canvas-source" value={manual ? 'custom' : 'builtin'} onChange={e => switchMode(e.target.value)}>
          <option value="builtin">{tr('动作窗口', 'Windows')}</option>
          <option value="custom">{tr('手写程序', 'Program')}</option>
        </select>
      </label>}
      <label>{tr('重复次数', 'Repeat')}
        <select data-testid="canvas-repeat" value={config.repeat ?? 1} onChange={e => patch({ repeat: Number(e.target.value) })}>
          {Array.from({ length: 8 }, (_, i) => <option key={i}>{i + 1}</option>)}
        </select>
      </label>
    </div>
    {manual ? <>
      <label>{tr('S0 程序', 'S0 program')}
        <textarea rows={8} data-testid="canvas-program" spellCheck={false} value={config.program}
          placeholder="policy(1,0.2,0,0)" onChange={e => patch({ program: e.target.value })} />
      </label>
      <small>{tr('每行一条直控指令。仅支持受限语法，不能运行 JavaScript。', 'One direct command per line. Restricted syntax only. No JavaScript.')}</small>
      <button type="button" data-testid="canvas-program-example" onClick={() => replaceProgram('policy(1,0.2,0,0)\npolicy(1,0,0,0)')}>
        {tr('填入策略示例', 'Use policy example')}
      </button>
      {script.current !== undefined && script.current !== config.program &&
        <button type="button" data-testid="canvas-program-restore" onClick={() => replaceProgram(script.current!)}>
          {tr('恢复上一份手写程序', 'Restore previous program')}
        </button>}
    </> : <>
      {selectSkill && <small>{tr('预设会替换本块的动作。技能按接线顺序编入 S0，时长以 0.02 秒为单位。正值向前、向左或左转。', 'A preset replaces these windows. Skills run in link order before S0. Use 0.02 s increments. Positive values move forward, left or turn left.')}</small>}
      <small>{tr('需连接动作策略。每段 0.02–10 秒，速度与转向均为 −1 至 1。', 'Connect a policy. Each window lasts 0.02–10 s. Speed and yaw range from −1 to 1.')}</small>
      {commands.map((command, i) => {
        const id = 'canvas-command-' + i
        const name = tr('窗口 ', 'Window ') + (i + 1)
        return <div className="ci-step" key={i} data-testid={id}>
          <div className="ci-row">
            <strong>{name}</strong>
            <button type="button" data-testid={id + '-up'} aria-label={tr('上移', 'Move up ') + name}
              disabled={!i} onClick={() => move(i, -1)}>↑</button>
            <button type="button" data-testid={id + '-down'} aria-label={tr('下移', 'Move down ') + name}
              disabled={i === commands.length - 1} onClick={() => move(i, 1)}>↓</button>
            <button type="button" data-testid={id + '-remove'} aria-label={tr('删除', 'Remove ') + name}
              onClick={() => patch({ commands: commands.filter((_, j) => i !== j) })}>{tr('删除', 'Remove')}</button>
          </div>
          <div className="ci-pair">
            {fields.map(([key, label]) => <label key={key}>{label}
              <input type="number" data-testid={id + '-' + key} aria-label={name + ' ' + label}
                step={selectSkill && key === 'seconds' ? 0.02 : 'any'} min={key === 'seconds' ? 0.02 : -1} max={key === 'seconds' ? 10 : 1}
                value={emptyField === id + key ? '' : command?.[key] ?? ''}
                onBlur={() => setEmptyField('')} onChange={e => {
                  setEmptyField(e.target.value === '' ? id + key : '')
                  const number = e.target.valueAsNumber
                  if (Number.isFinite(number)) patch({ commands: commands.map((c, j) => i === j ? { ...c, [key]: number } : c) })
                }} />
            </label>)}
          </div>
        </div>
      })}
      <button type="button" data-testid="canvas-add-command" disabled={commands.length >= DIRECT_MAX_STEPS}
        onClick={() => patch({ commands: [...commands, { seconds: 1, vx: 0, vy: 0, yaw: 0 }] })}>
        {tr('添加动作窗口', 'Add window')} · {commands.length}/{DIRECT_MAX_STEPS}
      </button>
    </>}
  </>
}

export function ControlCanvasInspector(props: Props) {
  return <Inspector key={props.node.id} {...props} />
}

function Inspector({ node, downloadRegion, robots, onChange, onOpen, tr, readOnly }: Props) {
  const { config, kind } = node
  const custom = useRef<string | undefined>(undefined)
  const previous = useRef<string | undefined>(undefined)
  const camera = useRef(config.camera)
  const gitPreset = useRef(config.preset === 'openskydive' ? 'openskydive' : 'miniskydive')
  const source = config.source ?? (kind === 'policy' || kind === 'vla' ? 'bound' : 'builtin')
  const previousNote = useRef('')
  const selected = robots.find(r => r.entityId === config.entityId)
  const patch = (values: CanvasConfig) => {
    if (!readOnly) onChange({ ...node, config: { ...config, ...values } })
  }
  const choices: [CanvasSource, string][] = []
  if (kind === 'policy') choices.push(['bound', tr('实例已绑定的策略', 'Bound policy')])
  if (kind === 'vla') choices.push(['bound', tr('已绑定的权重', 'Bound weights')], ['session', tr('会话视觉模型', 'Session vision model')])
  if (kind === 'wam') choices.push(['builtin', tr('内置运动学预测', 'Kinematic prediction')], ['custom', tr('自定义参数', 'Custom parameters')])
  if (kind === 's2') choices.push(['builtin', tr('内置反馈控制', 'Built-in feedback')], ['session', tr('会话模型', 'Session model')],
    ['custom', tr('自定义规则', 'Custom rules')], ['github', tr('GitHub 参考方案', 'GitHub references')])
  function choose(next: CanvasSource) {
    const update: CanvasConfig = { source: next }
    if (source === 'github' && config.preset) gitPreset.current = config.preset
    if (kind === 's2') {
      update.preset = next === 'github' ? gitPreset.current : next === 'builtin' ? 'feedback' : undefined
      // 模板说明不是人类目标。首次切到会话模型时需显式输入，不把默认说明交给生成并仿真。
      if (next === 'session' && source !== 'session') {
        previousNote.current = config.focus ?? ''
        update.focus = ''
      } else if (source === 'session' && next !== 'session') update.focus = previousNote.current
    }
    if (kind === 'vla' && source === 'session') camera.current = config.camera
    if (kind === 'vla') update.camera = next === 'session' ? camera.current ?? 'free' : undefined
    if (kind === 'wam') update.preset = next === 'builtin' ? 'kinematic' : undefined
    if (source === 'custom') {
      custom.current = config.settings
      update.settings = undefined
    }
    if ((kind === 'wam' || kind === 's2') && next === 'custom')
      update.settings = custom.current ?? JSON.stringify(examples[kind], null, 2)
    patch(update)
  }
  const reference = config.preset === 'miniskydive' || config.preset === 'openskydive' ? references[config.preset] : undefined
  return <section className="lya-inspector" key={node.id} data-testid="canvas-inspector" aria-label={tr('节点属性', 'Node properties')}>
    <style>{styles}</style>
    <fieldset disabled={readOnly}>
      <div className="ci-row"><strong>{kind.toUpperCase()}</strong>{readOnly && <small>{tr('只读', 'Read only')}</small>}</div>
      <label>{tr('节点名称', 'Node name')}
        <input data-testid="canvas-label" value={node.label} onChange={e => !readOnly && onChange({ ...node, label: e.target.value })} />
      </label>
      {kind === 'robot' && <>
        <label>{tr('机器人实例', 'Robot instance')}
          <select data-testid="canvas-robot" value={config.entityId ?? ''} onChange={e => {
            const robot = robots.find(r => r.entityId === e.target.value)
            patch({ entityId: robot?.entityId ?? '', robot: robot?.robot })
          }}>
            <option value="">{tr('请选择实例', 'Choose an instance')}</option>
            {!selected && config.entityId && <option disabled value={config.entityId}>{tr('不可用', 'Unavailable')} · {config.entityId}</option>}
            {robots.map(r => <option key={r.entityId} value={r.entityId}>{r.name} · {r.entityId}</option>)}
          </select>
        </label>
        {config.entityId && <small>{[config.robot, config.entityId].filter(Boolean).join(' · ')}</small>}
        {!robots.length && <small>{tr('当前没有可选实例，请先添加机器人。', 'Add a robot to select its instance.')}</small>}
      </>}
      {choices.length > 0 && <label>{tr('来源', 'Source')}
        <select data-testid="canvas-source" value={source} onChange={e => choose(e.target.value as CanvasSource)}>
          {!choices.some(([key]) => key === source) && <option disabled value={source}>{tr('请重新选择', 'Choose again')}</option>}
          {choices.map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select>
      </label>}
      {kind === 'vla' && source === 'session' && <label>{tr('仿真机位名称', 'Camera name')}
        <input data-testid="canvas-camera" value={config.camera ?? ''} placeholder="free" onChange={e => patch({ camera: e.target.value })} />
        <small>{tr('free 使用引擎相机。执行时会将画面发送给会话模型。', 'Use free for the engine camera. Execution sends images to the session model.')}</small>
      </label>}
      {(kind === 'vla' || kind === 'policy') && <>
        {source === 'bound' && <small>{tr('执行前需核对目标实例的绑定。', 'Verify the target instance binding before execution.')}</small>}
        <button type="button" data-testid={'canvas-open-' + kind} onClick={() => onOpen(kind)}>
          {kind === 'vla' ? tr('打开 VLA 页面', 'Open VLA') : tr('打开策略库', 'Open policy library')}
        </button>
      </>}
      {kind === 'wam' && <small>{tr('根据速度做短期运动学预测，不使用预训练权重。', 'Short-term kinematic prediction from velocity. No pretrained weights.')}</small>}
      {kind === 's2' && <label>{source === 'session' ? tr('会话模型目标', 'Session model objective') : tr('目标说明', 'Objective note')}
        <textarea rows={3} maxLength={1024} data-testid="canvas-focus" value={config.focus ?? ''} onChange={e => patch({ focus: e.target.value })} />
        <small data-testid="canvas-focus-help">{source === 'session'
          ? tr('目标供会话模型决策。填写目标不会立即执行。', 'The session model uses this objective. Editing it starts no action.')
          : tr('目标说明不会改写 S0。请在 S0 设置动作，核对后再确认执行。反馈控制调整策略窗口。', 'This note does not rewrite S0. Set actions in S0 and review them before confirming. Feedback adjusts policy windows.')}</small>
      </label>}
      {kind === 's2' && source === 'session' && <S2ModelSources tr={tr} region={downloadRegion} />}
      {kind === 's2' && <LiveTracking config={config} patch={patch} tr={tr}/> }
      {kind === 's2' && source === 'github' && <>
        <label>{tr('参考方案', 'Reference')}
          <select data-testid="canvas-preset" value={config.preset ?? ''} onChange={e => patch({ preset: e.target.value })}>
            {!reference && <option value="" disabled>{tr('请选择方案', 'Choose a reference')}</option>}
            <option value="miniskydive">MiniSkydive</option><option value="openskydive">OpenSkydive</option>
          </select>
        </label>
        {reference && <a href={'https://github.com/' + reference[0] + '/tree/' + reference[1]} target="_blank" rel="noopener noreferrer">
          {reference[0]} · {reference[1].slice(0, 8)} ↗
        </a>}
        <small>{tr('使用内置算法适配，不下载或执行仓库代码。', 'Built-in adaptation. Repository code is never downloaded or run.')}</small>
      </>}
      {(kind === 's2' || kind === 'wam') && source === 'custom' && <Settings previous={previous} kind={kind} config={config} patch={patch} tr={tr} />}
      {kind === 's1' && <Commands config={config} tr={tr}
        patch={values => patch(values.commands ? { ...values, preset: 'custom' } : values)}
        selectSkill={preset => {
          if (readOnly || !skillPresets.includes(preset)) return
          const label = skillPresets.some(key => node.label === skillTitle(key, tr)) ? skillTitle(preset, tr) : node.label
          const commands = preset === 'custom' && config.commands?.length ? config.commands : s1Commands(preset)
          onChange({ ...node, label, config: { ...config, commands, preset } })
        }} />}
      {kind === 's0' && <Commands config={config} patch={patch} tr={tr} />}
    </fieldset>
  </section>
}
