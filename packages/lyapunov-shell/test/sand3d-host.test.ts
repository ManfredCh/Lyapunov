import { afterEach, expect, test } from 'bun:test'
import { link, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { MockAdapter, textResponse } from '../../../.upstream/deepseek-harness-0.4.0-rc.1/packages/core/agent-loop/tests/mock-adapter.ts'
import { SceneOperations } from '../../scene-kit/src/operations.ts'
import { sessionNamespace } from '../../lyapunov-contracts/src/session-scope.ts'
import { registerSand3D } from '../src/sand3d-host.ts'
import { sandDefaults, validateSandSpec, type SandView } from '../src/sand3d-contract.ts'
import { parseSandDraft, requestSandDraft, sandSelection } from '../src/sand3d-model.ts'
import { sandRead } from '../src/sand3d-artifacts.ts'

type Job = {
  owner: string
  kind: string
  run: () => { done: Promise<{ status: string }>; cancel: () => void }
}
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'sand3d-host-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const scene = new SceneOperations(join(root, 'scene'))
  const queued: Job[] = []
  const locked = new Set(['locked'])
  const selected = { provider: 'local-test', model: 'text-model' }
  const agents = new Map(['a', 'b', 'locked', 'empty'].map(id => [id, {
    session: { header: { id }, id }, model: { current: () => id === 'empty' ? undefined : selected },
  }]))
  const requests: any[] = []
  let output = JSON.stringify(sandDefaults.table)
  let finish = 'stop'
  let onRequest = (_signal: AbortSignal): Promise<void> => Promise.resolve()
  const sessionController = {
    resolveAgent: async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: Error('Unknown') },
  }
  const services: Record<string, unknown> = {
    agents, sessionController,
    sandboxPolicy: { resolve: ({ session }: any) => ({ mode: locked.has(session.id) ? 'read-only' : 'workspace-write' }) },
    llm: {
      async *stream(req: any) {
        requests.push(req)
        await onRequest(req.signal)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: output }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: output } }
        yield { type: 'finish', reason: { kind: finish } }
      },
    },
  }
  const ctx = {
    get: (key: string) => services[key],
    sessionController,
    jobs: {
      start(job: Job) { queued.push(job); return String(queued.length) },
      async wait() {},
    },
    effect: (init: () => () => Promise<void>) => cleanups.push(init()),
  } as unknown as Context
  let handle!: (req: Request) => Promise<Response>
  registerSand3D(ctx, (path, methods, fn) => {
    expect(path).toBe('sand3d')
    expect(methods).toEqual(['GET', 'POST'])
    handle = fn
  }, {
    captureRoot: join(root, 'captures'), productRoot: resolve(import.meta.dir, '../../..'),
    sceneFor(key) { expect(key).toBe('a'); return scene },
    downloadRegion: () => 'en_US',
  })
  const dispatch = (session: string, input?: object | string, extra = '') => {
    const url = new URL('https://example.invalid/sand3d?sessionId=' + session + extra)
    return handle(new Request(url, {
      method: input ? 'POST' : 'GET', body: input ? typeof input === 'string' ? input : JSON.stringify(input) : undefined,
    }))
  }
  const view = async (session: string, input?: object | string) => (await (await dispatch(session, input)).json()) as SandView
  return {
    root, scene, queued, requests, locked, selected, dispatch, view,
    reply(text: string, reason = 'stop') { output = text; finish = reason },
    before(fn: typeof onRequest) { onRequest = fn },
    execute() {
      const next = queued.shift()!
      expect(next.kind).toBe('sand3d_asset')
      return next.run()
    },
  }
}

test('模板严格限定毫米尺寸、孔位、颜色和受支持字段，拒绝包含脚本的输入', () => {
  for (const spec of Object.values(sandDefaults)) {
    expect(validateSandSpec(spec)).toEqual(spec)
    expect(parseSandDraft(JSON.stringify(spec))).toEqual(spec)
    expect(parseSandDraft('\x60\x60\x60json\n' + JSON.stringify(spec) + '\n\x60\x60\x60')).toEqual(spec)
  }
  for (const invalid of [null, [], { kind: 'constructor' }, { ...sandDefaults.door, holePitch: 10 },
    { ...sandDefaults.plate, holePitch: 118 }, { ...sandDefaults.table, width: Infinity },
    { ...sandDefaults.box, height: -1 }, { ...sandDefaults.plate, depth: '60' }, { ...sandDefaults.box, color: 'blue' },
    { ...sandDefaults.table, script: 'hidden' }]) expect(() => validateSandSpec(invalid)).toThrow()
  expect(() => parseSandDraft('{"kind":"door","kind":"table"}')).toThrow(/单一/)
  expect(() => parseSandDraft('import os')).toThrow()
})

test('状态查询不安装环境、不请求模型；拒绝匿名、只读、未知字段和无模型的草稿', async () => {
  const f = await fixture()
  expect(await f.view('a')).toMatchObject({ modelReady: true, installed: false, phase: 'idle', route: 'local-test/text-model' })
  expect(await f.view('empty')).toMatchObject({ modelReady: false })
  for (const id of ['', 'unknown']) await expect(f.view(id)).rejects.toThrow()
  for (const action of ['draft', 'install', 'generate', 'import'])
    await expect(f.view('locked', { action })).rejects.toThrow(/READ_ONLY/)
  await expect(f.view('empty', { action: 'draft', prompt: '桌子' })).rejects.toThrow(/会话模型/)
  await expect(f.view('a', { action: 'draft', prompt: 'a'.repeat(1201) })).rejects.toThrow()
  await expect(f.view('a', { action: 'install', region: 'en_US' })).rejects.toThrow()
  await expect(f.view('a', { action: 'generate', spec: { ...sandDefaults.door, path: 'outside' } })).rejects.toThrow()
  await expect(f.view('a', '{"action":"draft","action":"install"}')).rejects.toThrow()
  await expect(f.view('a', ' '.repeat(17000))).rejects.toThrow(/过大/)
  expect(f.queued).toHaveLength(0)
  expect(f.requests).toHaveLength(0)
  expect(await readdir(f.root)).not.toContain('sand3d')
})

test('参数提取只调用当前会话一次，无工具，无建模和场景写入；非法输出与切换模型均拒绝', async () => {
  const f = await fixture()
  const draft = { action: 'draft', prompt: '棕色的桌子' }
  const prepared = await f.view('a', draft)
  expect(prepared.phase).toBe('drafting')
  await expect(f.view('a', draft)).rejects.toThrow(/已有/)
  expect((await f.execute().done).status).toBe('completed')
  expect(await f.view('a')).toMatchObject({ phase: 'drafted', spec: sandDefaults.table, runId: prepared.runId })
  expect(f.requests).toHaveLength(1)
  expect(f.requests[0]).toMatchObject({ sessionId: 'a', ...f.selected, purpose: 'lyapunov-sand3d' })
  expect(f.requests[0].tools).toBeUndefined()
  expect((await f.view('b')).phase).toBe('idle')
  expect(await readdir(f.root)).not.toContain('sand3d')
  await expect(f.view('b', { action: 'import', runId: prepared.runId })).rejects.toThrow()
  for (const [output, reason] of [['import os', 'stop'], [JSON.stringify(sandDefaults.table), 'max-tokens']]) {
    f.reply(output, reason)
    await f.view('a', draft)
    expect((await f.execute().done).status).toBe('failed')
    expect((await f.view('a')).spec).toBeUndefined()
  }
  f.reply(JSON.stringify(sandDefaults.plate))
  f.before(async () => { f.selected.model = 'changed' })
  await f.view('a', draft)
  expect((await f.execute().done).status).toBe('failed')
  expect((await f.view('a')).error).toContain('切换')
})

test('会话可取消正在进行的模型调用；排队任务取消或会话改成只读后不再安装', async () => {
  const f = await fixture()
  f.before(signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('已取消')), { once: true })))
  const task = await f.view('a', { action: 'draft', prompt: '桌子' })
  const run = f.execute()
  await expect(f.view('b', { action: 'cancel', runId: task.runId })).rejects.toThrow()
  expect((await f.view('a', { action: 'cancel', runId: task.runId })).phase).toBe('cancelled')
  expect((await run.done).status).toBe('killed')
  const queued = await f.view('a', { action: 'install' })
  await expect(f.view('b', { action: 'install' })).rejects.toThrow(/另一个/)
  await f.view('a', { action: 'cancel', runId: queued.runId })
  await f.view('b', { action: 'install' })
  expect((await f.execute().done).status).toBe('killed')
  f.locked.add('b')
  expect((await f.execute().done).status).toBe('failed')
  expect(await readdir(f.root)).not.toContain('sand3d')
})

test('模型不响应取消时立即返回，迟到的回复不能覆盖新任务', async () => {
  const f = await fixture()
  let release!: () => void
  f.before(() => new Promise(resolve => { release = resolve }))
  const task = await f.view('a', { action: 'draft', prompt: '门' })
  const old = f.execute()
  expect((await f.view('a', { action: 'cancel', runId: task.runId })).phase).toBe('cancelled')
  expect((await old.done).status).toBe('killed')
  f.before(async () => {})
  const fresh = await f.view('a', { action: 'draft', prompt: '桌子' })
  await f.execute().done
  release()
  await new Promise(resolve => setTimeout(resolve, 1))
  expect(await f.view('a')).toMatchObject({ runId: fresh.runId, phase: 'drafted', spec: sandDefaults.table })
})

test('拒绝链接、伪造 GLB 与未知格式；未安装时不会自动下载', async () => {
  const f = await fixture()
  await f.view('a', { action: 'generate', spec: sandDefaults.plate })
  expect((await f.execute().done).status).toBe('failed')
  expect((await f.view('a')).error).toContain('sand3d')
  const output = join(f.root, 'output')
  await mkdir(output)
  const original = join(f.root, 'outside')
  await writeFile(original, Buffer.alloc(80))
  await symlink(original, join(output, 'asset.glb'))
  await link(original, join(output, 'asset.zip'))
  await writeFile(join(output, 'asset.usda'), 'invalid'.repeat(10))
  for (const fmt of ['glb', 'zip', 'usda'] as const) await expect(sandRead(f.root, fmt)).rejects.toThrow()
  await expect(sandRead(f.root, '../outside' as any)).rejects.toThrow()
  expect(f.requests).toHaveLength(0)
})


test('真实 DSH 会话以用户所选模型接收一次参数请求，不获得宿主工具', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sand3d-model-'))
  const ctx = new Context()
  try {
    await ctx.plugin(Timer)
    await mountAgentLoopTestDependencies(ctx)
    const h = await mountAgentLoopTestHarness(ctx)
    const adapter = new MockAdapter([textResponse(JSON.stringify(sandDefaults.door))])
    ctx.llm.registerAdapter(['sand-test'], adapter)
    const agent = await h.create(SessionId('sand-asset'), { provider: 'sand-test', model: 'local' }, { cwd: root })
    const selection = sandSelection(ctx, agent)
    expect(selection).toEqual({ provider: 'sand-test', model: 'local' })
    const out = await requestSandDraft(ctx, agent, selection!, '生成一扇门', new AbortController().signal)
    expect(out).toEqual(sandDefaults.door)
    expect(adapter.requests).toHaveLength(1)
    expect(adapter.requests[0]?.tools).toBeUndefined()
    expect(JSON.stringify(adapter.requests[0]?.messages)).toContain('生成一扇门')
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
}, 20000)

/** 显式指定本机的独立安装副本时，额外验收到真实网格、素材库和三维场景。 */
if (process.env.LYAPUNOV_TEST_SAND_MODULES) test('实际 Blender 和 sand3d 生成、下载与入库，不发任意模型请求', async () => {
  const f = await fixture()
  const modules = join(f.root, 'sand3d', 'modules')
  await mkdir(join(f.root, 'sand3d'), { mode: 0o700 })
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  await promisify(execFile)('cp', ['-al', '--', process.env.LYAPUNOV_TEST_SAND_MODULES!, modules])
  const probe = await f.view('a')
  if (!probe.installed) throw Error(probe.detail)
  const draft = await f.view('a', { action: 'draft', prompt: '桌子' })
  expect(draft.installed).toBe(true)
  expect((await f.execute().done).status).toBe('completed')
  expect((await f.view('a')).phase).toBe('drafted')
  const before = await f.scene.create({ sceneId: 'objects' })
  for (const spec of Object.values(sandDefaults)) {
    const task = await f.view('a', { action: 'generate', spec })
    expect(task.phase).toBe('generating')
    const job = await f.execute().done
    const done = await f.view('a')
    if (job.status !== 'completed') throw Error(done.error)
    expect(done.phase).toBe('done')
    expect(done.result?.faces).toBeGreaterThan(0)
    const args = '&runId=' + task.runId + '&format='
    for (const format of ['glb', 'usda', 'zip']) {
      const response = await f.dispatch('a', undefined, args + format)
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(40)
    }
    await expect(f.dispatch('b', undefined, args + 'glb')).rejects.toThrow()
    const attach = { action: 'import', runId: task.runId }
    const imported = await f.view('a', attach)
    expect(imported.phase).toBe('imported')
    expect((await f.view('a', attach)).asset).toEqual(imported.asset)
    expect((await f.scene.scene.snapshot(before.sceneId)).revision).toBe(before.revision)
    const resource = await f.scene.resources.get(imported.asset!.resourceId, imported.asset!.version)
    expect(resource.category).toBe('object')
    expect(resource.physicalizationRequest).toBe(false)
    console.log('SAND_ASSET', spec.kind, done.result?.vertices, done.result?.faces, resource.parsed.kind)
    const path = join(sessionNamespace(join(f.root, 'sand3d'), 'a'), task.runId!, 'output', 'asset.glb')
    await writeFile(path, Buffer.alloc(100))
    await expect(f.dispatch('a', undefined, args + 'glb')).rejects.toThrow()
  }
  expect(f.requests).toHaveLength(1)
}, 150000)
