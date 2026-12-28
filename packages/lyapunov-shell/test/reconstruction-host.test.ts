import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { checkReconstructionOutput, registerReconstructedSplat, registerReconstruction, validateReconstructionOptions } from '../src/reconstruction-host.ts'
import { SceneOperations } from '../../scene-kit/src/operations.ts'

const options = { maxFrames: 96, maxWidth: 800, fps: 2, steps: 1500, mode: 'sequential' as const }

test('重建参数只接受完整且有界的设置，无序匹配另有帧数上限', () => {
  for (const valid of [
    { ...options, maxFrames: 8, maxWidth: 320, fps: .1, steps: 100 },
    { ...options, maxFrames: 4096, maxWidth: 2048, fps: 10, steps: 30000 },
    { ...options, maxFrames: 300, mode: 'unordered' as const },
    { ...options, maxFrames: 613, mode: 'incremental' as const },
  ]) expect(validateReconstructionOptions(valid)).toEqual(valid)
  for (const invalid of [null, [], {}, ...[
    { maxFrames: 7 }, { maxFrames: 4097 }, { maxFrames: 8.5 }, { maxWidth: 319 },
    { maxWidth: 2049 }, { fps: NaN }, { fps: Infinity }, { fps: 0 }, { fps: 11 },
    { steps: '100' }, { steps: 30001 }, { steps: 99 }, { mode: 'other' },
    { mode: 'unordered', maxFrames: 301 }, { output: '/outside' },
  ].map(change => ({ ...options, ...change }))]) {
    expect(() => validateReconstructionOptions(invalid)).toThrow()
  }
})

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), 'lyapunov-reconstruction-host-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  return root
}

test('输出核验按 PLY 顶点数量计数，拒绝截断、非有限值及取消后的读取', async () => {
  const path = join(await temporaryRoot(), 'scene.ply')
  const properties = 'x y z opacity f_dc_0 f_dc_1 f_dc_2 scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3'.split(' ')
  const header = Buffer.from(['ply', 'format binary_little_endian 1.0', 'element vertex 2',
    ...properties.map(key => 'property float ' + key), 'end_header', ''].join('\n'))
  const vertex = Buffer.alloc(properties.length * 4)
  vertex.writeFloatLE(1, properties.indexOf('rot_0') * 4)
  const vertex2 = Buffer.from(vertex)
  for(let k=0;k<3;k++)vertex2.writeFloatLE(1,4*k)
  const data = Buffer.concat([header, vertex, vertex2])
  const controller = new AbortController()
  const inspect = () => checkReconstructionOutput(path, controller.signal)
  await writeFile(path, data)
  expect(await inspect()).toMatchObject({ gaussians: 2, bytes: data.byteLength })
  const dir = await temporaryRoot()
  const scene = new SceneOperations(dir,{layout:{worlds:join(dir,'worlds'),assets:join(dir,'assets'),
    robots:join(dir,'robots'),catalog:join(dir,'catalog'),cache:join(dir,'cache')}})
  const before = await scene.create({sceneId:'reconstruction-test'})
  const {resource,snapshot} = await registerReconstructedSplat(scene,path,'regression-1')
  expect(snapshot).toBeUndefined()
  expect(resource.parsed.kind).toBe('splat')
  expect(resource.category).toBe('background')
  expect(resource.storage).toBe('materialized')
  expect(resource.physicalizationRequest).toBe(false)
  const single = await registerReconstructedSplat(new SceneOperations(await temporaryRoot()),path,'single-root')
  expect(single.resource.storage).toBe('cas')
  await writeFile(path, data.subarray(0, -1))
  await expect(inspect()).rejects.toThrow()
  const mounted = await scene.mount({sceneId:before.sceneId,resourceId:resource.ref.resourceId,version:resource.ref.version})
  expect(mounted.snapshot.revision).toBe(before.revision+1)
  expect(mounted.snapshot.entities.find(x=>x.entityId===mounted.entityId)?.components.collision).toBeUndefined()
  const invalid = Buffer.from(data)
  invalid.writeFloatLE(NaN, header.length)
  await writeFile(path, invalid)
  await expect(inspect()).rejects.toThrow()
  await writeFile(path, data)
  controller.abort()
  await expect(inspect()).rejects.toThrow()
})

type Handler = (req: Request) => Promise<Response>
type Job = {
  owner: string
  kind: string
  run: (job: { append: (text: string) => void }) => { done: Promise<{ status: string }> }
}
type View = { runId: string; phase: string; error?: string }

/** 只收下 Job 描述。正常可写的任务绝不启动，既不探测本机依赖也不调用安装器。 */
async function fixture(downloadRegion?: () => 'zh_CN' | 'en_US') {
  const root = await temporaryRoot()
  const handlers = new Map<string, Handler>()
  const queued: Job[] = []
  const readOnly = new Set<string>(['locked'])
  const agents = new Map(['a', 'b', 'locked'].map(id => [id, { session: { header: { id } } }]))
  const sessionController = { resolveAgent: async (id: string) => agents.has(id)
    ? { agent: agents.get(id) } : { error: Error('unknown') } }
  const services: Record<string, unknown> = {
    agents, sessionController,
    sandboxPolicy: { resolve: ({ session }: { session: { header: { id: string } } }) =>
      ({ mode: readOnly.has(session.header.id) ? 'read-only' : 'workspace-write' }) },
  }
  let rejectNext = false
  const ctx = {
    get: (name: string) => services[name],
    sessionController,
    jobs: {
      start(job: Job) {
        if (rejectNext) {
          rejectNext = false
          throw Error('队列拒绝 ' + join(root, 'modules', 'private.log'))
        }
        queued.push(job)
        return 'job-' + queued.length
      },
      wait: async () => undefined,
    },
    effect: (effect: () => () => Promise<void>) => cleanups.push(effect()),
  } as unknown as Context
  registerReconstruction(ctx, (path, methods, handler) => {
    for (const method of methods) handlers.set(method + ' ' + path, handler)
  }, {
    captureRoot: join(root, 'capture'), productRoot: root, downloadRegion,
    sceneFor: () => { throw Error('未核验的结果不得调用场景导入') },
  })
  function dispatch(session: string, action?: string, runId?: string) {
    const chunk = action === 'chunk'
    const method = action ? 'POST' : 'GET'
    const path = chunk ? 'reconstruction-chunk' : 'reconstruction'
    const url = new URL('https://local.invalid/' + path)
    if (session) url.searchParams.set('sessionId', session)
    if (chunk) {
      url.searchParams.set('runId', runId ?? '')
      url.searchParams.set('index', '0')
      url.searchParams.set('offset', '0')
    }
    const body = chunk ? new Uint8Array([1]) : action ? JSON.stringify({ action, runId, options }) : undefined
    return handlers.get(method + ' ' + path)!(new Request(url, { method, body }))
  }
  const view = async (session: string, action?: string, runId?: string) =>
    await (await dispatch(session, action, runId)).json() as View
  const raw = (body: string, headers?: HeadersInit) => handlers.get('POST reconstruction')!(
    new Request('https://local.invalid/reconstruction?sessionId=a', { method: 'POST', headers, body }),
  )
  const probe = (provider: string) => handlers.get('GET reconstruction')!(new Request('https://local.invalid/reconstruction?sessionId=a&provider='+encodeURIComponent(provider)))
  return { root, dispatch, view, raw, probe, queued, readOnly, rejectOnce: () => { rejectNext = true } }
}

test('拒绝非对象请求及超限请求，不能借助低报长度绕过流式检查', async () => {
  const { raw, root, queued } = await fixture()
  for (const input of ['null', '[]', '1']) await expect(raw(input)).rejects.toThrow('重建参数格式错误')
  const limit = 3 * 1024 ** 2
  await expect(raw('{}', { 'content-length': String(limit + 1) })).rejects.toThrow('重建请求体过大')
  await expect(raw(' '.repeat(limit) + '{}', { 'content-length': '2' })).rejects.toThrow('重建请求体过大')
  expect(queued).toHaveLength(0)
  expect(await readdir(root)).toEqual([])
})

test('无绑定和只读写入在创建任务前拒绝，不能用伪造 runId 操作其他会话', async () => {
  const { root, dispatch, queued } = await fixture()
  await expect(dispatch('', 'install')).rejects.toThrow('SESSION_NOT_BOUND')
  await expect(dispatch('unknown', 'install')).rejects.toThrow('SESSION_NOT_BOUND')
  for (const action of ['install', 'upload', 'chunk', 'start', 'import']) {
    await expect(dispatch('locked', action, 'forged')).rejects.toThrow('SCENE_POLICY_READ_ONLY')
  }
  expect(queued).toHaveLength(0)
  expect(await readdir(root)).toEqual([])
})

test('同一会话的并发请求只入队一次，拒绝跨会话操作，撤去写权限后仍可停止', async () => {
  const { root, view, dispatch, queued, readOnly } = await fixture()
  const results = await Promise.allSettled([view('a', 'install'), view('a', 'install')])
  expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1)
  expect(queued).toHaveLength(1)
  expect(queued[0]).toMatchObject({ owner: 'a', kind: 'reconstruction_3dgs' })
  const current = await view('a')
  expect(current.phase).toBe('installing')
  expect(current.runId).toBeTruthy()
  await expect(dispatch('a', 'upload')).rejects.toThrow('当前会话已有重建任务')
  for (const action of ['chunk', 'start', 'cancel', 'import']) {
    await expect(dispatch('b', action, current.runId)).rejects.toThrow('重建任务已切换')
  }
  expect(await view('a')).toEqual(current)
  readOnly.add('a')
  expect((await view('a', 'cancel', current.runId)).phase).toBe('cancelled')
  // 仅让已取消且已撤权的回调迟到，验证不会越过任务开头的中止检查。
  const late = queued[0]!.run({ append() {} })
  expect((await late.done).status).toBe('killed')
  expect((await view('a')).phase).toBe('cancelled')
  expect(await readdir(root)).toEqual([])
})

test('任务提交失败后可重试，新任务不能被旧运行标识取消或写入', async () => {
  const { root, view, dispatch, queued, rejectOnce } = await fixture()
  rejectOnce()
  await expect(dispatch('a', 'install')).rejects.toThrow('队列拒绝')
  const failed = await view('a')
  expect(failed.phase).toBe('failed')
  expect(failed.error).toContain('队列拒绝')
  expect(failed.error).not.toContain(root)
  const fresh = await view('a', 'install')
  expect(fresh.runId).not.toBe(failed.runId)
  expect(queued).toHaveLength(1)
  for (const action of ['chunk', 'start', 'cancel', 'import']) {
    await expect(dispatch('a', action, failed.runId)).rejects.toThrow('重建任务已切换')
  }
  await expect(dispatch('a', 'start', fresh.runId)).rejects.toThrow('请先完成上传')
  await expect(dispatch('a', 'import', fresh.runId)).rejects.toThrow('没有可导入')
  await expect(dispatch('a', 'other', fresh.runId)).rejects.toThrow('未知重建操作')
  const status = await dispatch('a')
  expect(status.headers.get('cache-control')).toContain('no-store')
  expect(await status.json()).toEqual(fresh)
  expect(await readdir(root)).toEqual([])
})

test('只接入 Brush，安装时读取一次区域，探测、状态与取消不下载', async () => {
  let reads = 0
  let region: 'zh_CN' | 'en_US' = 'zh_CN'
  const {raw, probe, view, queued, root} = await fixture(() => { reads++; return region })
  for (const provider of ['unknown', 'perfgs', '']) {
    await expect(probe(provider)).rejects.toThrow('不支持此重建引擎')
    for (const action of ['install', 'upload']) {
      await expect(raw(JSON.stringify({action,provider}))).rejects.toThrow('不支持此重建引擎')
    }
  }
  expect(queued).toHaveLength(0)
  expect(reads).toBe(0)
  const result = await (await raw(JSON.stringify({action:'install', provider:'brush'}))).json() as View
  expect(result).toMatchObject({provider:'brush', phase:'installing'})
  expect(queued).toHaveLength(1)
  expect(reads).toBe(1)
  region = 'en_US'
  expect(await view('a')).toEqual(result)
  expect(await (await probe('brush')).json()).toEqual(result)
  await expect(raw(JSON.stringify({action:'start', runId:result.runId, provider:'brush', options}))).rejects.toThrow('不允许切换')
  expect(await view('a','cancel',result.runId)).toMatchObject({provider:'brush', phase:'cancelled'})
  expect(reads).toBe(1)
  expect(await view('a','install')).toMatchObject({provider:'brush', phase:'installing'})
  expect(reads).toBe(2)
  expect(await readdir(root)).toEqual([])
})
