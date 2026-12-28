import { randomUUID } from 'node:crypto'
import { access } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-jobs'
import { bindSessionId, sessionNamespace, sessionIdOf } from '../../lyapunov-contracts/src/session-scope.ts'
import { sandInstall, sandInterpreter, sandStatus } from '../../lyapunov-product-bundle/src/sand3d-provider.ts'
import { uniqueCanvasJSON } from '../../robot-workflows/src/canvas-supervisor.ts'
import type { SceneOperations } from '../../scene-kit/src/operations.ts'
import { requireWritableScene } from '../../scene-kit/src/plugin.ts'
import { readDownloadRegion } from './preferences-host.ts'
import { importSandAsset, runSandGenerator, sandDirectory, sandRead, sandTypes } from './sand3d-artifacts.ts'
import { SAND_PROMPT_LIMIT, validateSandSpec, type SandFormat, type SandView } from './sand3d-contract.ts'
import { requestSandDraft, sandSelection } from './sand3d-model.ts'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap { sand3d_asset: 'sand3d_asset' }
}

type Register = (path: string, methods: readonly ('GET' | 'POST')[], fn: (req: Request) => Promise<Response>) => void
type Task = {
  dir: string
  view: SandView
  abort: AbortController
  job?: Promise<void>
  hashes?: Record<SandFormat, string>
}

const cache = { 'cache-control': 'private, no-store' }
const response = (data: SandView) => Response.json(data, { headers: cache })
const active = (task?: Task) => !!task && ['installing', 'drafting', 'generating', 'importing'].includes(task.view.phase)
const errorText = (e: unknown) => String(e instanceof Error ? e.message : e)
  .replace(/(?:https?:\/\/|file:\/\/)\S+/gi, '[地址]')
  .replace(/(?:\/[^/\s]+){2,}/g, '[本机路径]')
  .replace(/(?:bearer\s+|(?:token|api[_-]?key|password|authorization)\s*[:=]\s*)\S+/gi, '[凭据]')
  .slice(0, 320)

async function requestBody(req: Request) {
  const limit = 16 * 1024
  if (Number(req.headers.get('content-length')) > limit) throw Error('资产请求体过大。')
  const reader = req.body?.getReader()
  if (!reader) throw Error('资产请求体缺失。')
  const parts: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > limit) { await reader.cancel(); throw Error('资产请求体过大。') }
      parts.push(value)
    }
  } finally { reader.releaseLock() }
  let parsed: unknown
  try { parsed = uniqueCanvasJSON(Buffer.concat(parts).toString('utf8')) }
  catch { throw Error('资产请求需要无重复字段的 JSON 数据。') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('资产请求格式无效。')
  const body = parsed as Record<string, unknown>
  const { action } = body
  if (action !== 'install' && action !== 'generate' && action !== 'draft' && action !== 'cancel' && action !== 'import')
    throw Error('未知的资产操作。')
  const field = { install: '', draft: 'prompt', generate: 'spec', cancel: 'runId', import: 'runId' }[action]
  if (Object.keys(body).some(k => k !== 'action' && (!field || k !== field))) throw Error('资产请求含未授权字段。')
  return { action, body } as const
}

export function registerSand3D(ctx: Context, register: Register, config: {
  captureRoot?: string
  productRoot: string
  sceneFor: (key: string) => SceneOperations
  downloadRegion?: () => 'zh_CN' | 'en_US'
}) {
  const root = config.captureRoot ? join(dirname(resolve(config.captureRoot)), 'sand3d') : ''
  const modules = join(root, 'modules')
  const script = join(config.productRoot, 'packages/lyapunov-shell/python/sand3d_generate.py')
  const tasks = new Map<string, Task>()
  let runtime: Task | undefined
  let disposed = false
  let verified = false
  const probe = async () => {
    const status = await access(script).then(() => sandStatus(modules), () => ({ installed: false, reason: '当前安装包缺少 sand3d 建模程序。' }))
    verified = status.installed
    return status
  }
  function current(session: string, id: unknown) {
    const task = tasks.get(session)
    if (!task || typeof id !== 'string' || task.view.runId !== id) throw Error('资产任务已切换，请刷新。')
    return task
  }
  const release = (task: Task) => { if (runtime === task) runtime = undefined }
  const cancel = async (task: Task) => {
    if (task.view.phase === 'importing') { await task.job; return }
    if (!active(task)) return
    task.abort.abort()
    await task.job
    release(task)
    task.view = { phase: 'cancelled', runId: task.view.runId, installed: task.view.installed, detail: '资产任务已取消。' }
  }
  function submit(task: Task, session: string, label: string, produce: () => Promise<void>) {
    const { signal } = task.abort
    try {
      const id = ctx.jobs.start({
        owner: SessionId(session), kind: 'sand3d_asset', label, outputLimitBytes: 4096,
        run: () => {
          task.job = produce().catch(e => {
            task.view.phase = signal.aborted ? 'cancelled' : 'failed'
            task.view.detail = undefined
            task.view.progress = undefined
            if (!signal.aborted) task.view.error = errorText(e)
          }).finally(() => release(task))
          return {
            cancel: () => task.abort.abort(),
            done: task.job.then(() => {
              const status = signal.aborted ? 'killed' as const :
                task.view.phase === 'failed' ? 'failed' as const : 'completed' as const
              return { status, result: JSON.stringify(task.view) }
            }),
          }
        },
      })
      // 由原生任务管理取消和进度，面板按 runId 读取结果，完成不触发第二个模型回合。
      void ctx.jobs.wait(id, 24 * 60 * 60 * 1000, SessionId(session)).catch(() => {})
    } catch {
      release(task)
      task.view.phase = 'failed'
      task.view.error = '无法创建资产任务，请稍后重试。'
    }
  }

  register('sand3d', ['GET', 'POST'], async req => {
    if (!root || disposed) throw Error('资产生成工作区未就绪。')
    const params = new URL(req.url).searchParams
    const session = await bindSessionId(ctx, params.get('sessionId'), 'sand3d')
    if (req.method === 'GET' && params.has('format')) {
      const task = current(session, params.get('runId'))
      const format = params.get('format') as SandFormat
      if (!Object.hasOwn(sandTypes, format) || !task.hashes || !['done', 'imported'].includes(task.view.phase))
        throw Error('未找到该格式的已验证资产。')
      const data = await sandRead(task.dir, format, task.hashes[format])
      if (disposed || tasks.get(session) !== task) throw Error('资产任务已切换。')
      return new Response(new Uint8Array(data), { headers: {
        ...cache, 'content-type': sandTypes[format], 'x-content-type-options': 'nosniff',
        'content-disposition': (format === 'glb' ? 'inline' : 'attachment') + '; filename="asset.' + format + '"',
      } })
    }
    const resolved = await ctx.sessionController.resolveAgent(SessionId(session))
    if ('error' in resolved || sessionIdOf(resolved.agent) !== session) throw Error('无法确认原生会话归属。')
    const agent = resolved.agent
    const check = () => {
      if (disposed || sessionIdOf(agent) !== session) throw Error('当前会话已关闭。')
      requireWritableScene(ctx, agent, '资产生成与素材入库')
    }
    const snapshot = (view: SandView): SandView => {
      const selected = sandSelection(ctx, agent)
      return { ...view, modelReady: !!selected, route: selected ? selected.provider + '/' + selected.model : undefined }
    }
    const show = (task: Task) => response(snapshot(task.view))
    if (req.method === 'GET') {
      const previous = tasks.get(session)
      if (active(previous)) return show(previous!)
      const status = await probe()
      const latest = tasks.get(session)
      if (latest) {
        if (!active(latest)) latest.view.installed = status.installed
        return show(latest)
      }
      return response(snapshot({ phase: 'idle', installed: status.installed, detail: status.reason && errorText(status.reason) }))
    }
    const { action, body } = await requestBody(req)
    if (action === 'cancel') {
      const task = current(session, body.runId)
      await cancel(task)
      return show(task)
    }
    check()
    if (action === 'import') {
      const task = current(session, body.runId)
      if (task.view.phase === 'imported') return show(task)
      if (task.view.phase !== 'done' || !task.hashes || !task.view.spec) throw Error('请先生成并检查资产。')
      const scene = config.sceneFor(session)
      task.view.phase = 'importing'
      const label = { box: '长方体', table: '桌子', door: '铰链门', plate: '双孔安装板' }[task.view.spec.kind]
      task.job = importSandAsset(scene, task.dir, label + ' · ' + task.view.runId!.slice(0, 8),
        task.hashes.glb, check).then(({ resource }) => {
        task.view.asset = { resourceId: resource.ref.resourceId, version: resource.ref.version }
        task.view.phase = 'imported'
        task.view.detail = '已导入素材库，当前场景尚未改变。'
      }).catch(e => {
        task.view.phase = 'done'
        throw Error(errorText(e))
      })
      await task.job
      return show(task)
    }
    const old = tasks.get(session)
    if (active(old)) throw Error('当前会话已有资产任务。')
    if (action !== 'draft' && runtime) throw Error('另一个资产任务正在使用建模环境，请稍后再试。')
    const spec = action === 'generate' ? validateSandSpec(body.spec) : undefined
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
    const selected = sandSelection(ctx, agent)
    if (action === 'draft') {
      if (!prompt || prompt.length > SAND_PROMPT_LIMIT) throw Error('请输入 1 至 1200 字符的资产描述。')
      if (!selected) throw Error('请先选择当前会话模型，或手动设置参数。')
    }
    const region = action === 'install' ? config.downloadRegion?.() ?? readDownloadRegion(ctx) : undefined
    const runId = randomUUID()
    const dir = join(sessionNamespace(root, session), runId)
    const task: Task = { dir, abort: new AbortController(), view: {
      runId, phase: action === 'draft' ? 'drafting' : action === 'install' ? 'installing' : 'generating',
      installed: verified, spec,
    } }
    tasks.set(session, task)
    if (action !== 'draft') runtime = task
    const { signal } = task.abort
    const progress = (fraction: number, detail: string) => {
      if (!signal.aborted && tasks.get(session) === task) {
        task.view.progress = Math.max(0, Math.min(fraction, 1))
        task.view.detail = errorText(detail)
      }
    }
    const validate = () => { signal.throwIfAborted(); check() }
    const label = { install: '安装 sand3d', draft: '提取资产参数', generate: '生成三维资产' }[action]
    submit(task, session, label, async () => {
      validate()
      if (action === 'draft') {
        task.view.detail = '正在使用当前会话模型提取参数。'
        const draft = await requestSandDraft(ctx, agent, selected!, prompt, signal)
        validate()
        task.view.spec = draft
        task.view.phase = 'drafted'
        task.view.detail = '参数已提取，请检查尺寸后再生成模型。'
        return
      }
      if (action === 'install') {
        await sandDirectory(root)
        await sandDirectory(modules)
        validate()
        await sandInstall(modules, { signal, progress }, region!)
      }
      validate()
      const status = await probe()
      validate()
      task.view.installed = status.installed
      if (!status.installed) throw Error(status.reason || '请先安装 sand3d。')
      if (action === 'install') {
        task.view.phase = 'idle'
        progress(1, '已安装并校验 sand3d。')
        return
      }
      await sandDirectory(join(root, 'sessions'))
      await sandDirectory(dirname(dir))
      validate()
      task.view.detail = '正在构造网格并导出模型。'
      const artifact = await runSandGenerator(sandInterpreter(modules), script, dir, spec!, signal)
      validate()
      task.hashes = artifact.sha256
      task.view.result = artifact.result
      task.view.phase = 'done'
      progress(1, '网格已生成。碰撞和惯量需另行配置。')
    })
    return show(task)
  })
  ctx.effect(() => async () => {
    disposed = true
    await Promise.allSettled([...tasks.values()].map(cancel))
    tasks.clear()
  })
}
