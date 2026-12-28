import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isMap, isSeq, parseDocument, type YAMLSeq } from 'yaml'

/**
 * DSH 0.4 的配置编辑器把完整 config 存在 profile 层。启动参数再写 config 会覆盖已保存的模型，
 * 还会让编辑器因最终值不一致而拒绝保存。仅在游客自己的层里补初始配置，保留显式选择和凭据引用。
 */
const settings = [
  {
    id: 'agent-default-model',
    name: '@deepseek-ai/dsh-agent-default-model',
    flags: { initiallyUnconfigured: true, manualOnlyPresentation: 'guest' },
  },
  { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', flags: { requireCompositionPolicy: true } },
]

async function seed(path: string, profile: boolean) {
  const info = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e
    return undefined
  })
  if (!info && !profile) return
  if (info && !info.isFile()) throw Error('GUEST_MODEL_PROFILE_NOT_REGULAR: ' + path)
  const before = info ? await readFile(path, 'utf8') : '[]\n'
  const doc = parseDocument(before, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
  })
  if (doc.errors.length || !isSeq(doc.contents)) throw Error('GUEST_MODEL_PROFILE_INVALID: ' + path)
  const entries: YAMLSeq = doc.contents
  let changed = false
  for (const { id, name, flags } of settings) {
    const row = entries.items.findLast(
      (item) =>
        isMap(item) &&
        item.get('id') === id &&
        !item.has('insert') &&
        (!item.get('name') || item.get('name') === name) &&
        item.has('config'),
    )
    if (!row) {
      if (profile) {
        entries.add(doc.createNode({ id, config: id === 'llm-pi-ai' ? { providers: {}, ...flags } : flags }))
        changed = true
      }
      continue
    }
    const config = isMap(row) && row.get('config')
    if (!isMap(config)) throw Error('GUEST_MODEL_CONFIG_INVALID: ' + id)
    if (id === 'agent-default-model' && config.get('manualOnly') === true) continue
    for (const [key, value] of Object.entries(flags)) {
      if (config.get(key) === value) continue
      config.set(key, value)
      changed = true
    }
  }
  if (!changed) return
  entries.flow = false
  await writeFileAtomic(path, String(doc), { mode: 0o600, dirMode: 0o700 })
}

/** 与 DSH ConfigEditor 使用相同锁和锁顺序。仅处理单独的 Guest 根目录。 */
export async function prepareGuestModelProfile(dir: string) {
  const home = join(dir, '..', '..', 'cordis.patch.yml')
  await withFileLock(join(dir, 'package.json'), () =>
    withFileLock(home, async () => {
      await seed(home, false)
      await seed(join(dir, 'cordis.patch.yml'), true)
    }),
  )
}
