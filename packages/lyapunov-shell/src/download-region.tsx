import { useState, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { IconChevronDownOutlineRegular, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import { downloadSources } from '../../lyapunov-product-bundle/src/download-endpoints.ts'
import { defaultPreferences, PREFERENCES_NAMESPACE, type Preferences } from './preferences.ts'

type Props = {
  scope: ConfigForm<Preferences>
  locale: Pick<Context['locale'], 'subscribe' | 'getSnapshot'>
}

const muted = { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: '18px' }

/** 仅订阅地区值，其他偏好变化不引起整个工作台重绘。未读到当前 profile 时不推测下载地址。 */
export function useDownloadRegion(ctx: Context): Preferences['downloadRegion'] | undefined {
  const scope = ctx.get('configForms')?.get<Preferences>(PREFERENCES_NAMESPACE)
  return useSyncExternalStore(
    listener => scope?.subscribe(listener) ?? (() => {}),
    () => {
      const saved = scope?.getSnapshot()
      return saved?.status === 'ready' ? saved.value?.downloadRegion ?? defaultPreferences.downloadRegion : undefined
    },
    () => undefined,
  )
}

export function DownloadRegionRow({ scope, locale }: Props) {
  const snapshot = useSyncExternalStore(listener => scope.subscribe(listener), () => scope.getSnapshot(), () => scope.getSnapshot())
  const lang = useSyncExternalStore(listener => locale.subscribe(listener), () => locale.getSnapshot().active, () => locale.getSnapshot().active)
  const tr = (zh: string, en: string) => lang.startsWith('zh') ? zh : en
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const active = snapshot.value?.downloadRegion ?? defaultPreferences.downloadRegion
  const ready = snapshot.status === 'ready'
  const writable = ready && snapshot.writable && !saving
  const options = [
    { id: 'zh_CN', label: tr('中国大陆 · zh_CN', 'Mainland China · zh_CN') },
    { id: 'en_US', label: tr('美国 · en_US', 'United States · en_US') },
  ]
  const choose = async (id: string) => {
    setOpen(false)
    if (!writable || id === active || (id !== 'zh_CN' && id !== 'en_US')) return
    setSaving(true)
    setFailed(false)
    try {
      const saved = await scope.mutate([{ op: 'set', path: ['downloadRegion'], value: id }], snapshot.revision)
      if (!saved) setFailed(true)
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }
  const title = tr('下载区域', 'Download region')
  const unavailable = snapshot.status === 'unavailable'
  const label = ready ? options.find(item => item.id === active)?.label
    : unavailable ? tr('不可用', 'Unavailable') : tr('正在读取…', 'Loading…')
  const enabled = writable && open
  return <div data-testid="download-region-row" style={{ padding: '16px 0', minWidth: 0 }}>
    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
      <span style={{ flex: '1 1 auto', fontSize: 14, lineHeight: '22px' }}>{title}</span>
      <Menu open={enabled} onClose={() => setOpen(false)} items={options} selectedId={active}
        onSelect={id => void choose(id)} align="end" portal
        anchor={<button type="button" aria-label={title} aria-haspopup="menu" aria-expanded={enabled}
          disabled={!writable} onClick={() => setOpen(value => !value)}
          style={{ display: 'inline-flex', gap: 12, alignItems: 'center', padding: '7px 14px', maxWidth: '100%',
            border: 'none', borderRadius: 'var(--dsw-radius-md)', font: 'inherit', fontSize: 14, lineHeight: '22px',
            background: 'var(--dsw-alias-bg-module-platform)', color: 'var(--dsw-alias-label-primary)',
            opacity: writable ? 1 : .65, cursor: writable ? 'pointer' : 'default', overflowWrap: 'anywhere' }}>
          {label}<IconChevronDownOutlineRegular size={14}/>
        </button>}/>
    </div>
    {failed && <div role="alert" style={{ ...muted, color: 'var(--dsw-alias-state-error-primary)' }}>
      {tr('区域未保存，请核对当前值后重试。', 'Region not saved. Check the current value and retry.')}
    </div>}
    {(!ready || !snapshot.writable || saving) && <div role="status" style={muted}>
      {unavailable ? tr('当前工作台未提供下载区域设置。', 'Download region settings are unavailable in this workspace.')
        : !ready ? tr('等待本地偏好连接。', 'Waiting for local preferences.')
        : saving ? tr('正在保存区域…', 'Saving region…') : tr('当前偏好只读。', 'Preferences are read-only.')}
    </div>}
    {ready && <details style={{ ...muted, marginTop: 4 }}>
      <summary style={{ cursor: 'pointer', width: 'fit-content' }}>{tr('查看下载来源', 'View download sources')}</summary>
      <p style={{ margin: '8px 0' }}>{tr(
        '下载区域和界面语言可分别设置，保存后从下次下载生效。重建和资产生成使用所选区域的 Python 包源，Brush 使用 GitHub 发布包。',
        'Language and download region are independent. New downloads use the regional Python index for reconstruction and asset generation. Brush uses GitHub releases.',
      )}{' '}{active === 'zh_CN'
        ? tr('Hugging Face 使用 hf-mirror.com 镜像。', 'Hugging Face uses the hf-mirror.com mirror.')
        : tr('Hugging Face 直连 huggingface.co 官方站点。', 'Hugging Face connects directly to huggingface.co.')}
      </p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 16px' }}>
        {downloadSources(active).map(({ name, url }) => <a key={name} href={url} title={url}
          style={{ color: 'var(--dsw-alias-link)', overflowWrap: 'anywhere' }}
          target="_blank" rel="noopener noreferrer">{name} · {new URL(url).hostname}</a>)}
      </div>
    </details>}
  </div>
}

/** 原生「通用」中，语言为 0，外观为 10。区域偏好使用当前 profile 的独立字段。 */
export function applyDownloadRegion(root: Context) {
  root.inject(['slots', 'locale', 'configForms'], ctx => {
    const scope = ctx.configForms.get<Preferences>(PREFERENCES_NAMESPACE)
    ctx.slots.inject('settings.general.item', () => ctx.slots.register({
      name: 'settings.general.item', id: 'lyapunov-download-region', order: 5,
      inject: () => ({ scope, locale: ctx.locale }),
    }, DownloadRegionRow))
  })
}
