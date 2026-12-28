import { useEffect, useRef, useState } from 'react'
import type { Translate } from './entity-editor.tsx'
import type { PolicyPanelPorts } from './policy-panel-action.ts'
import type { LocalPolicyEntry } from '../../policy-registry/src/local-policy-file-contract.ts'
import type { ControlIdentity, ControlTarget } from '../../robot-workflows/src/direct-program.ts'
import { importLocalPolicy } from './local-policy-import.ts'

export type VisionSelection = { identity: ControlIdentity; label: string } | { camera: string; label: string }
type CachedVla = { label: string; identity: ControlIdentity }
type Props = {
  active: boolean
  writable: boolean
  target?: ControlTarget
  command: PolicyPanelPorts['command']
  chooseFile?: () => Promise<string | undefined>
  onSelect: (choice: VisionSelection) => void
  tr: Translate
}

/** 视觉动作有独立输入、预检与缓存列表。只读观测/动作契约，不沿用 Policy 的激活结论。 */
export function VlaLibraryPanel({ active, writable, target, command, chooseFile, onSelect, tr }: Props) {
  const [source, setSource] = useState('weights')
  const [entries, setEntries] = useState<LocalPolicyEntry[]>([])
  const [models, setModels] = useState<CachedVla[]>([])
  const [path, setPath] = useState('')
  const [camera, setCamera] = useState('free')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const [choice, setChoice] = useState<VisionSelection>()
  const serial = useRef(0)
  const showError = (e: unknown) =>
    setError((e instanceof Error ? e.message : String(e)).replace(/^P\d+:\s*(?:Error:\s*)?/, ''))
  const invalidate = () => {
    serial.current++
    setChoice(undefined)
    setError('')
    setNote('')
    setBusy(false)
  }
  const targetKey = JSON.stringify(target)
  useEffect(() => {
    invalidate()
    return () => {
      serial.current++
    }
  }, [targetKey])
  useEffect(() => {
    if (!active) return
    let live = true
    void command('policy_download_sources', {})
      .then((result) => {
        if (!live) return
        setEntries((result.localEntries ?? []).filter((e: LocalPolicyEntry) => e.kinds?.includes('vla')))
        setModels(result.vlaModels ?? [])
      })
      .catch((e) => {
        if (live) setError(String(e))
      })
    return () => {
      live = false
    }
  }, [active, targetKey])
  const entry = entries.find((e) => source === 'entry:' + e.id)
  const cache = models.find(
    (m) =>
      source === 'cache:' + m.identity.modelId ||
      (entry?.identity?.provider === m.identity.provider &&
        entry.identity.modelId === m.identity.modelId &&
        entry.identity.revision === m.identity.revision),
  )
  const vision = source === 'vision'
  const run = async (operation: 'load' | 'choose' | 'prepare') => {
    const n = ++serial.current,
      current = () => serial.current === n
    setError('')
    setNote('')
    setChoice(undefined)
    setBusy(true)
    try {
      if (vision) {
        if (!target || !camera.trim()) throw Error('DIRECT_CAMERA_REQUIRED')
        const result = await command('robot_direct', {
          ...target,
          action: 'vision',
          profile: { planner: 'session', vision: { camera: camera.trim() } },
        })
        if (!current()) return
        setChoice({ camera: camera.trim(), label: result.route })
        setNote(tr('模型接受图像，机位已读回。尚未发送图像。', 'Image input and camera verified. No frame sent.'))
        return
      }
      if (cache) {
        if (operation === 'prepare') {
          const r = await command('policy_prepare', { kind: 'vla', ...cache.identity })
          if (!current()) return
          if (r.status !== 'PREPARED' && r.preparedMode !== 'policy') throw Error(r.message ?? r.code ?? r.status)
        }
        if (!target) throw Error(tr('先启动匹配的物理世界', 'Start a compatible world first'))
        const result = await command('policy_match', { ...target, ...cache.identity })
        if (!current()) return
        if (result.status !== 'MATCHED' || !result.vlaAdapter || result.sceneRevision !== target.expectedRevision) {
          const reasons = (result.differences ?? [])
            .map((r: { reason: string }) => r.reason)
            .slice(0, 3)
            .join(' · ')
          throw Error(
            tr(
              '未匹配当前实例。需已准备的 SmolVLA 和 LIBERO 双相机环境。',
              'Requires prepared SmolVLA and a matching two-camera LIBERO environment.',
            ) +
              ' ' +
              reasons,
          )
        }
        setChoice(cache)
        setNote(tr('图像、状态和动作接口已匹配。', 'Image, state and action interfaces matched.'))
        return
      }
      let status
      if (entry) {
        status = await command('policy_load_local', { ...target, kind: 'vla', entryId: entry.id })
      } else {
        const file = operation === 'choose' ? await chooseFile?.() : path.trim()
        if (!current() || !file) return
        setPath(file)
        const receipt = await importLocalPolicy({ command, current }, file, { ...target, kind: 'vla' })
        if (!current()) return
        if (receipt.face.failure) throw Error(receipt.face.failure.message ?? receipt.face.failure.code)
        if (!receipt.entry) throw Error('VLA_REGISTRATION_UNCONFIRMED')
        setEntries((rows) => [receipt.entry!, ...rows.filter((row) => row.id !== receipt.entry!.id)])
        setSource('entry:' + receipt.entry.id)
        if (receipt.entry.adapterId === 'libero-smolvla-v1') {
          setNote(
            tr(
              '已校验 SmolVLA 的权重和两份配置。下一步可准备 LIBERO 适配器。',
              'SmolVLA checkpoint and configurations verified. Prepare the LIBERO adapter next.',
            ),
          )
          return
        }
        status = receipt.face.state
      }
      if (!current()) return
      if (status?.status === 'BLOCKED') throw Error(status.message ?? status.code)
      setNote(
        tr(
          '权重已登记。执行前还需匹配相机、语言输入和动作映射。',
          'Weights registered. Execution still requires matching cameras, language input and action mapping.',
        ),
      )
    } catch (e) {
      if (current()) showError(e)
    } finally {
      if (current()) setBusy(false)
    }
  }
  return (
    <div className="lya-control-form" data-testid="robot-vla-library">
      <label>
        {tr('视觉语言动作模型', 'Vision-language-action model')}
        <select
          data-testid="vla-source"
          value={source}
          onChange={(e) => {
            invalidate()
            setSource(e.target.value)
          }}
        >
          <option value="weights">{tr('本地 VLA 权重', 'Local VLA weights')}</option>
          {entries.map((e) => (
            <option key={e.id} value={'entry:' + e.id}>
              {e.label}
            </option>
          ))}
          {models.map((m) => (
            <option key={m.identity.modelId} value={'cache:' + m.identity.modelId}>
              {m.label} · {tr('本机缓存', 'local cache')}
            </option>
          ))}
          <option value="vision">{tr('会话视觉模型 · 动作建议', 'Session vision model · action proposals')}</option>
        </select>
      </label>
      {source === 'weights' && (
        <>
          <label>
            {tr('权重文件或 SmolVLA 目录', 'Weights or SmolVLA folder')}
            <input
              type="text"
              value={path}
              data-testid="vla-path"
              onChange={(e) => {
                invalidate()
                setPath(e.target.value)
              }}
              placeholder="model.safetensors / .onnx / .pt"
            />
          </label>
          <div className="lya-row">
            {chooseFile && (
              <button onClick={() => void run('choose')} disabled={!writable || busy}>
                {tr('选择文件', 'Choose file')}
              </button>
            )}
            <button
              className="lya-primary"
              data-testid="vla-load"
              disabled={!writable || busy || !path.trim()}
              onClick={() => void run('load')}
            >
              {tr('加载 VLA 权重', 'Load VLA weights')}
            </button>
          </div>
          <p className="lya-help">
            {tr(
              '完整目录需含 config.json、train_config.json 和 model.safetensors。仅登记，不会运动。',
              'A full folder requires config.json, train_config.json and model.safetensors. Registration does not move the robot.',
            )}
          </p>
        </>
      )}
      {cache && (
        <>
          <p className="lya-help">
            {cache.identity.modelId} · {cache.identity.revision.slice(0, 12)}
          </p>
          <p className="lya-help">
            {tr(
              '仅从已有缓存准备 LIBERO 适配器。需要环境与腕部图像、8 维状态和 7 维动作。',
              'Uses existing LIBERO cache only. Requires scene and wrist images, 8 state values and 7 actions.',
            )}
          </p>
          <button disabled={!writable || busy} onClick={() => void run('prepare')}>
            {tr('从缓存准备并检查', 'Prepare from cache and check')}
          </button>
        </>
      )}
      {vision && (
        <>
          <label>
            {tr('仿真相机名称', 'Simulation camera name')}
            <input
              type="text"
              data-testid="vla-camera"
              value={camera}
              onChange={(e) => {
                invalidate()
                setCamera(e.target.value)
              }}
            />
          </label>
          <p className="lya-help">
            {tr(
              'free 使用引擎自由机位。运行后将 RGB 和关节状态发给当前会话视觉模型，由 S0 执行动作建议。',
              'Use free for the engine camera. During execution the session vision model receives RGB and joint state and suggests actions for S0.',
            )}
          </p>
        </>
      )}
      {source !== 'weights' && (
        <button
          data-testid="vla-check"
          disabled={busy || (!target && !entry) || !writable}
          onClick={() => void run('load')}
        >
          {tr('检查当前实例', 'Check current instance')}
        </button>
      )}
      {!target && (
        <p className="lya-help">{tr('启动物理世界后可核对当前实例。', 'Start physics to check this instance.')}</p>
      )}
      {busy && <span role="status">{tr('正在检查…', 'Checking…')}</span>}
      {note && (
        <p className="lya-help" role="status" data-testid="vla-notice">
          {note}
        </p>
      )}
      {error && (
        <p className="lya-error" role="alert">
          {error}
        </p>
      )}
      {choice && (
        <button
          className="lya-primary"
          disabled={!writable || busy}
          data-testid="vla-couple"
          onClick={() => onSelect(choice)}
        >
          {tr('接入 SkyDive 直控', 'Connect to SkyDive')}
        </button>
      )}
    </div>
  )
}
