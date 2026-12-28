import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProcessSimProvider, type SimWorkerLaunchHook } from '../../sim-contract/src/python-transport.ts'
import { validObjectQuery, objectFrameMaxAgeMs } from '../../sim-contract/src/control-sources.ts'
import { SimError } from '../../sim-contract/src/index.ts'
import type { CaptureOptions, ObjectTrackOptions, ColorTrackOptions, ColorTrackSample, ControlRgbOptions, ControlRgbSample, WorldEvaluation, WorldOptions } from '../../sim-contract/src/index.ts'
import { resolveMuJoCoGlBackend, type MuJoCoGlBackend } from '../../sim-contract/src/mujoco-gl.ts'
import type { SceneSnapshot, WorldHandle, WorldWarning } from '../../lyapunov-contracts/src/types.ts'
import { SceneCollisionBuilder, type SceneCollisionBuildResult, type SceneCollisionCompilation } from './scene-collision/index.ts'
interface LabCamera {
  cameraName: string
  generation: number
  profile: Record<string, unknown>
  queued?: Record<string, unknown>
  deliveries: Record<string, unknown>[]
  chain: Promise<unknown>
}
export interface MuJoCoConfig {
  pythonPath?: string; workerPath?: string; renderBackend?: MuJoCoGlBackend
  labFaults?: boolean
  /** 人体原始clip/FK的显式计算设备；物理仍由同一MuJoCo World拥有。 */
  humanComputeDevice?: 'cpu' | 'cuda:0'
  /** 直连Provider的私有GPU内核缓存；产品会话优先沿既有运行根的scratch解析。 */
  humanGpuCacheRoot?: string
  /**
   * 按会话的执行接线（装配方造）：worker 收到的会话身份、会话运行根与原生有效权限策略都由此而来。
   * 不注入 = 保持历史直连 spawn（没有会话沙箱接线，调用方不得据此声称沙箱已生效）。
   */
  launch?: SimWorkerLaunchHook
}
export function resolveHumanComputeDevice(value: unknown = process.env.LYAPUNOV_HUMAN_COMPUTE_DEVICE): 'cpu' | 'cuda:0' {
  const device = value ?? 'cpu'
  if (device !== 'cpu' && device !== 'cuda:0') throw new RangeError('HUMAN_COMPUTE_DEVICE_INVALID: 人体计算设备须为cpu或cuda:0')
  return device
}
export class MuJoCoProvider extends ProcessSimProvider {
  /**
   * 场景碰撞：绑定实体（可信 splat/mesh 几何绑定）→ 分层碰撞补丁编译器。
   * 编译结果按世界缓存，键 = sourceKey + 绑定实体所在 Scene revision；
   * 构建器内部另有 canonical 源 LRU 与按内容键的编译缓存兜底。
   */
  private readonly collisionBuilder = new SceneCollisionBuilder()
  private readonly collisionWorlds = new Map<string, { key: string; result: SceneCollisionBuildResult }>()
  private readonly labCameras = new Map<string, LabCamera>()
  constructor(config: MuJoCoConfig = {}) {
    const here = dirname(fileURLToPath(import.meta.url))
    const humanComputeDevice = resolveHumanComputeDevice(config.humanComputeDevice)
    const humanGpuCacheRoot = config.humanGpuCacheRoot ?? process.env.LYAPUNOV_HUMAN_GPU_CACHE_ROOT
    if (humanGpuCacheRoot !== undefined && !isAbsolute(humanGpuCacheRoot)) throw new RangeError('HUMAN_GPU_CACHE_INVALID: GPU缓存须为明确的绝对私有路径')
    super({ pythonPath: config.pythonPath ?? process.env.LYAPUNOV_MUJOCO_PYTHON ?? resolve(here, '../../../.runtime/sim-python/bin/python'), workerPath: config.workerPath ?? resolve(here, '../python/worker.py'), engineName: 'MuJoCo', env: { LYAPUNOV_SIM_LAB_FAULTS: config.labFaults === true ? '1' : '0', MUJOCO_GL: resolveMuJoCoGlBackend(config.renderBackend), LYAPUNOV_HUMAN_COMPUTE_DEVICE: humanComputeDevice, ...(humanGpuCacheRoot === undefined ? {} : { LYAPUNOV_HUMAN_GPU_CACHE_ROOT: humanGpuCacheRoot }) }, ...(config.launch === undefined ? {} : { launch: config.launch }) })
  }
  /**
   * open 期碰撞缓存以占位键登记（此时 worldId 未定），open 返回后迁到真实 worldId。
   * `signal` 直接交给传输层：取消只结束本次尚未交付的 open（worker 与已交付的世界不动）。
   * 未交付的 open 写下的缓存条目由 `revertOwnWrites` 按**本次自己的写入清单**回滚——不是
   * 「进 open 前的那个对象变了就删」：同一 worldId 上并行的 sync 会在本 open 之后写一个新对象，
   * 按身份比较删除就会把别人写的条目一起清掉（实测可复现，见 test/open-cancel.test.ts）。
   */
  override async open(snapshot: SceneSnapshot, options: WorldOptions = {}, signal?: AbortSignal): Promise<WorldHandle> {
    const handle = await super.open(snapshot, options, signal)
    const pending = this.collisionWorlds.get('')
    if (pending) {
      this.collisionWorlds.delete('')
      this.collisionWorlds.set(handle.worldId, pending)
    }
    return handle
  }
  /** 只有**本次 open 自己写下**且仍未被别人改写的条目才回滚；`before` 为空即这次写之前不存在。 */
  protected override revertOwnWrites(writes: { key: string; after: unknown; before: unknown }[]): void {
    for (const write of [...writes].reverse()) {
      if (this.collisionWorlds.get(write.key) !== write.after) continue
      if (write.before === undefined) this.collisionWorlds.delete(write.key)
      else this.collisionWorlds.set(write.key, write.before as { key: string; result: SceneCollisionBuildResult })
    }
  }
  /** 缓存写入一律经这里：顺手把「改了什么、改之前是什么」报给本次 open 的写入清单。 */
  private writeCollisionEntry(key: string, entry: { key: string; result: SceneCollisionBuildResult } | undefined,
    written?: (key: string, after: unknown, before: unknown) => void): void {
    const before = this.collisionWorlds.get(key)
    if (entry === undefined) this.collisionWorlds.delete(key)
    else this.collisionWorlds.set(key, entry)
    if (entry !== before) written?.(key, entry, before)
  }
  /** 为 sync/open 追加 collisionPatches（无可信绑定或编译失败时无该键，worker 行为不变）。 */
  protected override async syncArgsExtras(worldId: string, snapshot: SceneSnapshot, _options: { forceRebuild?: boolean } = {}, signal?: AbortSignal,
    written?: (key: string, after: unknown, before: unknown) => void): Promise<Record<string, unknown> | undefined> {
    // 已取消的 open 不发请求：不编译，也不写任何缓存（晚到的 extras 不许污染下一次 open）。
    if (signal?.aborted) return undefined
    const { plan, warnings } = this.collisionBuilder.plan(snapshot)
    if (!plan) {
      // 无绑定实体不告警；有绑定但门禁/解析失败的告警在此收集。
      if (warnings.length) this.writeCollisionEntry(worldId, { key: '', result: { compilation: null, warnings } }, written)
      else this.writeCollisionEntry(worldId, undefined, written)
      return undefined
    }
    const key = `${plan.sourceKey}#${plan.revision}`
    const cached = this.collisionWorlds.get(worldId)
    const result = cached && cached.key === key ? cached.result : await this.collisionBuilder.build(snapshot)
    // 编译期间被取消：这次 open 不会发出，编译结果不进缓存（否则会迁给下一个 world）。
    if (signal?.aborted) return undefined
    this.writeCollisionEntry(worldId, { key, result }, written)
    if (!result.compilation) return undefined
    const patch: SceneCollisionCompilation = result.compilation
    return { collisionPatches: patch }
  }
  /** 把碰撞编译告警并入 sync 句柄的 warnings（SCENE_COLLISION_* 前缀，纯加法）。 */
  protected override syncHandleExtras(handle: WorldHandle, worldId: string): WorldHandle {
    const entry = this.collisionWorlds.get(worldId)
    if (!entry || entry.result.warnings.length === 0) return handle
    const existing = handle.warnings ?? []
    const seen = new Set(existing.map(item => `${item.code}${item.entityId ?? ''}${item.message}`))
    const merged: WorldWarning[] = [...existing]
    for (const item of entry.result.warnings) {
      const next: WorldWarning = item.entityId === undefined ? { code: item.code, message: item.message } : { code: item.code, entityId: item.entityId, message: item.message }
      const key = `${next.code}${next.entityId ?? ''}${next.message}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(next)
    }
    return { ...handle, warnings: merged }
  }
  protected override clearClosedWorldExtras(worldId: string): void {
    this.collisionWorlds.delete(worldId)
    this.labCameras.delete(worldId)
  }
  private async controlRgb(worldId: string, input: ControlRgbOptions, mode: 'track_color' | 'control_rgb' | 'track_object') {
    // 故障注入世界必须通过原有采集语义交付，不能经实时通道绕过扰动。
    if (this.labCameras.has(worldId)) throw new Error('TRACK_CAMERA_FAULT_ACTIVE')
    const sample = await this.request<ColorTrackSample & { encoded?: string }>(mode, { worldId, input })
    if (sample.worldId !== worldId || sample.generation !== input.expectedGeneration ||
        !Number.isSafeInteger(sample.sceneRevision) || sample.sceneRevision < 0 ||
        !Number.isSafeInteger(sample.stepIndex) || sample.stepIndex < 0)
      throw new Error('INVALID_CONTROL_CAMERA_FRAME')
    return sample
  }
  async trackColor(worldId: string, input: ColorTrackOptions): Promise<ColorTrackSample> {
    if (input && 'query' in input) throw Error('S1_OBJECT_QUERY_INVALID')
    return this.trackSample(await this.controlRgb(worldId, input, 'track_color'))
  }
  async trackObject(worldId: string, input: ObjectTrackOptions): Promise<ColorTrackSample> {
    if (!input || !validObjectQuery(input.query) || 'color' in input)
      throw Error('S1_OBJECT_QUERY_INVALID')
    // 传输层保留原请求编号直到 worker 回执，迟到的应答不会交给后续命令。
    let timer!: ReturnType<typeof setTimeout>
    try {
      return this.trackSample(await Promise.race([
        this.controlRgb(worldId, input, 'track_object'),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new SimError('S1_OBJECT_TIMEOUT', '视觉定位超时')), objectFrameMaxAgeMs)
        }),
      ]))
    } finally {
      clearTimeout(timer)
    }
  }
  private trackSample(sample: ColorTrackSample): ColorTrackSample {
    if (!Number.isFinite(sample.area) || sample.area < 0 || sample.area > 1 ||
        (sample.x === null ? sample.area !== 0 : !Number.isFinite(sample.x) || Math.abs(sample.x) > 1 || sample.area === 0))
      throw new Error('INVALID_TRACK_SAMPLE')
    return sample
  }
  async captureControlRgb(worldId: string, input: ControlRgbOptions): Promise<ControlRgbSample> {
    const { generation, sceneRevision, stepIndex, encoded } = await this.controlRgb(worldId, input, 'control_rgb')
    if (typeof encoded !== 'string' || encoded.length > 1048576) throw new Error('INVALID_CONTROL_CAMERA_IMAGE')
    const png = Buffer.from(encoded, 'base64')
    if (png.length < 33 || png.readUInt32BE(0) !== 0x89504e47 || png.readUInt32BE(4) !== 0x0d0a1a0a ||
        png.readUInt32BE(16) !== 512 || png.readUInt32BE(20) !== 384)
      throw new Error('INVALID_CONTROL_CAMERA_IMAGE')
    return { worldId, generation, sceneRevision, stepIndex, png }
  }
  override async capture(worldId: string, options: CaptureOptions): Promise<Record<string, unknown>> {
    const lab = this.labCameras.get(worldId)
    if (!lab || options.cameraName !== lab.cameraName || (lab.profile.frame_delay !== 1 && lab.profile.fault !== 'camera_freeze')) {
      return super.capture(worldId, options)
    }
    // 缓存帧仍走原用户文件权限。并行采集按同一测量通道串行交付。
    await this.requireUserFacingWrite('sensor_capture')
    const operation = lab.chain.then(async () => {
      if (this.labCameras.get(worldId) !== lab) throw new Error('GAUNTLET_CAMERA_GENERATION_CHANGED')
      const status = await this.request<{ stepIndex: number; faultStep: number | null }>('evaluation', {
        worldId, request: { kind: 'gauntlet-status', expectedGeneration: lab.generation },
      })
      const frozen = lab.profile.fault === 'camera_freeze' && status.faultStep !== null
      const delayed = lab.profile.frame_delay === 1 && lab.queued !== undefined
      const previous = lab.queued
      const latest = frozen ? undefined : await super.capture(worldId, options)
      if (this.labCameras.get(worldId) !== lab) throw new Error('GAUNTLET_CAMERA_GENERATION_CHANGED')
      if (latest) lab.queued = latest
      const selected = frozen || delayed ? previous : latest
      if (!selected) throw new Error('GAUNTLET_CAMERA_PRIME_REQUIRED')
      const delivery = { captureId: selected.captureId, originalStep: selected.stepIndex, requestedStep: status.stepIndex,
        frozen, delayed, ...(frozen && lab.profile.fault_restamp === true ? { faultyReportedStep: status.stepIndex } : {}) }
      if (lab.deliveries.length >= 256) lab.deliveries.shift()
      lab.deliveries.push(delivery)
      // 原帧步号、captureId 与文件均保持关联。被损坏的报送时钟只作为故障元数据。
      return structuredClone({ ...selected, gauntletDelivery: delivery })
    })
    lab.chain = operation.catch(() => undefined)
    return operation
  }
  async assess(worldId: string, request: WorldEvaluation) {
    const value = await this.request('evaluation', { worldId, request })
    if (request.kind === 'fork') await this.listWorlds()
    if (request.kind === 'gauntlet-configure') this.labCameras.set(worldId, {
      cameraName: request.cameraName, generation: request.expectedGeneration, profile: { ...request.profile }, deliveries: [], chain: Promise.resolve(),
    })
    if (request.kind === 'gauntlet-status' && value && typeof value === 'object') {
      return { ...value, cameraDeliveries: structuredClone(this.labCameras.get(worldId)?.deliveries ?? []) }
    }
    return value
  }
  override async dispose(): Promise<void> {
    this.collisionWorlds.clear()
    this.labCameras.clear()
    await super.dispose()
  }
}
