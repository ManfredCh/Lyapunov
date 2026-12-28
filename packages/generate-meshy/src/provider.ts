export interface CreateObjectRequest {
  input: {
    mode: "text-to-3d" | "image-to-3d"
    prompt: string
    referenceImageUri?: string
    referenceImageUris?: string[]
  }
  quality?: string
  pbr?: boolean
  texture?: boolean
}

import {
  allowedHostsFromEnv,
  allowPrivateAssetURLs,
  assertPublicHttpsURL,
  parsePublicHttpsURL,
} from "../../generate-hunyuan/src/url-safety.ts"

/**
 * 取消报告：本地等待已停止，但供应商 API 未请求远端取消，
 * 因此远端作业可能仍在运行。调用方必须据此决定是恢复查询还是人工处理。
 */
export type CancellationReport = {
  scope: "local"
  remoteStopRequested: false
  remoteMayStillRun: true
  /** 取消发生时是否已确认供应商 Task ID；false 表示提交结果未知（远端可能已创建作业）。 */
  submissionConfirmed: boolean
  operationId?: string
}

export class MeshyError extends Error {
  code?: string
  cancellation?: CancellationReport
  constructor(input: { message: string }) {
    super(input.message)
    this.name = "MeshyError"
  }
}

/** 跨层标识：provider 抛错时打上，operations 状态机据此把记录落为自动恢复终态 remote-lost。 */
export const REMOTE_JOB_LOST_CODE = "GENERATION_REMOTE_JOB_LOST"

export const MESHY_USER_AGENT = "Lyapunov/0.2.7"

export type GeneratedMesh = {
  readonly meshURL: string
  readonly thumbnailURL?: string
  readonly response: unknown
}

const POLL_ATTEMPTS_DEFAULT = 120
const POLL_INTERVAL_MS_DEFAULT = 5_000
const POLL_INTERVAL_MS_MIN = 1_000
const POLL_INTERVAL_MS_MAX = 60_000
const PROMPT_MAX_LENGTH = 800
const BASE_URL_DEFAULT = "https://api.meshy.ai"
const TEXT_SUBMIT_PATH_DEFAULT = "/openapi/v2/text-to-3d"
const IMAGE_SUBMIT_PATH_DEFAULT = "/openapi/v2/image-to-3d"
const MULTI_IMAGE_SUBMIT_PATH_DEFAULT = "/openapi/v2/multi-image-to-3d"
const QUERY_PATH_DEFAULT = "/openapi/v2/tasks/"

type RequestKind = "submit" | "query"

export type GenerateMeshOptions = {
  preparedPayload?: Record<string, unknown>
  submitPath?: string
  queryPath?: string
  resumeJobId?: string
  onSubmitted?: (id: string) => Promise<void>
  signal?: AbortSignal
  fetch?: typeof fetch
  apiKey?: string
  baseURL?: string
}

/**
 * 开发直连（不经中央账户网关）时本插件从宿主环境读取的键，按每一处读取逐条登记：
 *   `MESHY_API_KEY`——凭据（`apiKey`）；
 *   `MESHY_API_BASE_URL`——显式供应商入口（`endpoint`）；
 *   `MESHY_TEXT_SUBMIT_PATH` / `MESHY_IMAGE_SUBMIT_PATH` / `MESHY_MULTI_IMAGE_SUBMIT_PATH` / `MESHY_QUERY_PATH`
 *     ——提交与查询路径（`submitPathForMode` / `requestPath`）；
 *   `MESHY_MODEL` / `MESHY_TEXTURE_MODEL` / `MESHY_TEXTURE_RESOLUTION` / `MESHY_GEOMETRY_RESOLUTION`
 *     / `MESHY_PBR` / `MESHY_TEXTURE`——模型与生成档位（`generationOptionsPayload`）；
 *   `MESHY_POLL_ATTEMPTS` / `MESHY_POLL_INTERVAL_MS`——轮询（`pollGeneration`）；
 *   `MESHY_REFERENCE_IMAGE_HOSTS`——参考图公共 URL 的允许主机（`publicImageURL`）；
 *   `OBJECT_GENERATOR_ALLOW_PRIVATE_ASSET_URLS`——经共享助手读到的私有地址放行开关
 *     （`allowPrivateAssetURLs()`，`packages/generate-hunyuan/src/url-safety.ts`）。
 */
export const MESHY_DEVELOPER_ENV_KEYS = [
  "MESHY_API_KEY",
  "MESHY_API_BASE_URL",
  "MESHY_TEXT_SUBMIT_PATH",
  "MESHY_IMAGE_SUBMIT_PATH",
  "MESHY_MULTI_IMAGE_SUBMIT_PATH",
  "MESHY_QUERY_PATH",
  "MESHY_MODEL",
  "MESHY_TEXTURE_MODEL",
  "MESHY_TEXTURE_RESOLUTION",
  "MESHY_GEOMETRY_RESOLUTION",
  "MESHY_PBR",
  "MESHY_TEXTURE",
  "MESHY_POLL_ATTEMPTS",
  "MESHY_POLL_INTERVAL_MS",
  "MESHY_REFERENCE_IMAGE_HOSTS",
  "OBJECT_GENERATOR_ALLOW_PRIVATE_ASSET_URLS",
] as const

function env(name: string) {
  const value = process.env[name]?.trim()
  return value || undefined
}

function requiredEnv(name: string) {
  const value = env(name)
  if (!value) throw new MeshyError({ message: `${name} is required for object generation` })
  return value
}

function envInt(name: string, fallback: number, min: number, max: number) {
  const parsed = Number(env(name))
  const value = Number.isFinite(parsed) ? Math.trunc(parsed) : fallback
  return Math.min(Math.max(value, min), max)
}

function envBool(name: string) {
  const value = env(name)?.toLowerCase()
  if (!value) return
  if (["1", "true", "yes", "on"].includes(value)) return true
  if (["0", "false", "no", "off"].includes(value)) return false
  throw new MeshyError({ message: `${name} must be a boolean` })
}

function apiKey(value?: string) {
  return value ?? env("MESHY_API_KEY") ?? requiredEnv("MESHY_API_KEY")
}

function endpoint(pathname = "", overrideBaseURL?: string) {
  const baseURL = overrideBaseURL ?? env("MESHY_API_BASE_URL") ?? BASE_URL_DEFAULT
  if (!URL.canParse(baseURL)) throw new MeshyError({ message: "MESHY_API_BASE_URL must be an absolute URL" })
  const parsed = new URL(baseURL)
  if (parsed.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(parsed.hostname))
    throw new MeshyError({ message: "MESHY_API_BASE_URL must use https outside localhost" })
  if (parsed.username || parsed.password)
    throw new MeshyError({ message: "MESHY_API_BASE_URL must not include credentials" })
  return new URL(pathname, parsed).toString()
}

function submitPathForKind(kind: "text" | "image" | "multi-image", options?: GenerateMeshOptions) {
  if (options?.submitPath) return options.submitPath
  if (kind === "text") return env("MESHY_TEXT_SUBMIT_PATH") ?? TEXT_SUBMIT_PATH_DEFAULT
  if (kind === "image") return env("MESHY_IMAGE_SUBMIT_PATH") ?? IMAGE_SUBMIT_PATH_DEFAULT
  return env("MESHY_MULTI_IMAGE_SUBMIT_PATH") ?? MULTI_IMAGE_SUBMIT_PATH_DEFAULT
}

function queryPathForTask(taskId: string, options?: GenerateMeshOptions) {
  const base = options?.queryPath ?? env("MESHY_QUERY_PATH") ?? QUERY_PATH_DEFAULT
  return base.endsWith("/") ? base + encodeURIComponent(taskId) : `${base}/${encodeURIComponent(taskId)}`
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  return value as Record<string, unknown>
}

function stringField(value: unknown, key: string) {
  const item = record(value)?.[key]
  if (typeof item !== "string" || item.length === 0) return
  return item
}

function outputRecord(value: unknown) {
  return record(record(value)?.output) ?? record(value)
}

function errorMessage(input: unknown) {
  const taskError = record(record(input)?.task_error)
  const source = taskError ?? record(input)
  const code = stringField(source, "code")
  const message = stringField(source, "message")
  if (!code && !message) return
  return [code ? `[${code}]` : undefined, message ?? code].filter(Boolean).join(" ")
}

function jobID(input: unknown) {
  return stringField(input, "id") ?? stringField(input, "result")
}

function status(input: unknown) {
  return (stringField(input, "status") ?? "").toUpperCase()
}

function isDone(input: unknown) {
  return status(input) === "SUCCEEDED"
}

function isFailed(input: unknown) {
  return ["FAILED", "CANCELED", "CANCELLED"].includes(status(input))
}

function taskFailureMessage(input: unknown) {
  return errorMessage(input) ?? `Meshy task ${status(input) || "FAILED"}`
}

function fileURL(input: unknown) {
  const out = outputRecord(input)
  const urls = record(out?.model_urls)
  return stringField(urls, "glb") ?? stringField(urls, "gltf")
}

function thumbnailURL(input: unknown) {
  const out = outputRecord(input)
  return stringField(out, "thumbnail_url")
}

function parseRetryAfterMs(header: string | null) {
  if (!header) return undefined
  const seconds = Number(header.trim())
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined
  return Math.min(Math.max(Math.trunc(seconds * 1_000), POLL_INTERVAL_MS_MIN), POLL_INTERVAL_MS_MAX)
}

function cancelledLocally(taskId?: string) {
  const remote = taskId
    ? `远端作业未取消且可能仍在运行（task_id: ${taskId}）`
    : "提交结果未确认，远端作业可能已被创建并仍在运行"
  const error = new MeshyError({ message: `本地取消：已停止等待 Meshy 生成；${remote}` })
  error.code = "GENERATION_CANCELLED_LOCAL"
  error.cancellation = {
    scope: "local",
    remoteStopRequested: false,
    remoteMayStillRun: true,
    submissionConfirmed: taskId !== undefined,
    ...(taskId ? { operationId: taskId } : {}),
  }
  return error
}

function throwIfAborted(signal: AbortSignal | undefined, taskId?: string) {
  if (signal?.aborted) throw cancelledLocally(taskId)
}

async function waitForPoll(ms: number, signal: AbortSignal | undefined, taskId?: string) {
  throwIfAborted(signal, taskId)
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
    }
    const succeed = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const abort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(cancelledLocally(taskId))
    }
    const timer = setTimeout(succeed, ms)
    signal?.addEventListener("abort", abort, { once: true })
  })
  throwIfAborted(signal, taskId)
}

function requestFailure(input: unknown, fallbackMessage: string, lost = false) {
  const error = new MeshyError({ message: errorMessage(input) ?? fallbackMessage })
  if (lost) error.code = REMOTE_JOB_LOST_CODE
  return error
}

async function callAPI(
  kind: RequestKind,
  pathname: string,
  payload: Record<string, unknown> | undefined,
  fetcher: typeof fetch,
  options?: GenerateMeshOptions,
): Promise<{ json: unknown; retryAfterMs?: number }> {
  const url = endpoint(pathname, options?.baseURL)
  const key = apiKey(options?.apiKey)
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key.replace(/^Bearer\s+/i, "")}`,
    "User-Agent": MESHY_USER_AGENT,
  }
  if (kind === "submit") headers["Content-Type"] = "application/json"
  const response = await fetcher(url, {
    method: kind === "submit" ? "POST" : "GET",
    headers,
    ...(kind === "submit" ? { body: JSON.stringify(payload ?? {}) } : {}),
    signal: options?.signal,
  })
  const json = (await response.json().catch(() => undefined)) as unknown
  if (!response.ok) {
    const lost = kind === "query" && response.status === 404
    throw requestFailure(json, `Meshy request failed: ${response.status} ${response.statusText}`, lost)
  }
  return { json, retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")) }
}

async function publicImageURL(uri: string) {
  if (uri.startsWith("data:"))
    throw new MeshyError({ message: "referenceImageUri data URL is not supported: Meshy requires a public image URL" })
  try {
    parsePublicHttpsURL(uri, {
      label: "referenceImageUri",
      allowPrivate: allowPrivateAssetURLs(),
      allowedHosts: allowedHostsFromEnv("MESHY_REFERENCE_IMAGE_HOSTS"),
    })
    await assertPublicHttpsURL(uri, {
      label: "referenceImageUri",
      allowPrivate: allowPrivateAssetURLs(),
      allowedHosts: allowedHostsFromEnv("MESHY_REFERENCE_IMAGE_HOSTS"),
    })
  } catch (error) {
    throw new MeshyError({ message: error instanceof Error ? error.message : "referenceImageUri is not allowed" })
  }
  return uri
}

function normalizeTextureResolution(raw: string | undefined, label: string) {
  if (!raw) return undefined
  const value = raw.trim().toLowerCase()
  if (value === "standard") return "2k"
  if (value === "detailed") return "4k"
  if (["2k", "4k", "8k"].includes(value)) return value
  throw new MeshyError({ message: `${label} must be standard, detailed, 2k, 4k, or 8k` })
}

async function inputPayload(input: CreateObjectRequest, options?: GenerateMeshOptions) {
  if (input.input.mode === "text-to-3d") {
    const prompt = input.input.prompt
    if (typeof prompt !== "string" || !prompt.trim())
      throw new MeshyError({ message: "prompt is required for text-to-3d generation" })
    if ([...prompt].length > PROMPT_MAX_LENGTH)
      throw new MeshyError({ message: `prompt must be at most ${PROMPT_MAX_LENGTH} characters` })
    return {
      submitPath: submitPathForKind("text", options),
      fields: { prompt } as Record<string, unknown>,
    }
  }

  const uris = Array.from(
    new Set(
      [input.input.referenceImageUri ?? "", ...(input.input.referenceImageUris ?? [])]
        .map((uri) => uri.trim())
        .filter(Boolean),
    ),
  )
  if (!uris[0]) throw new MeshyError({ message: "referenceImageUri is required for image-to-3d generation" })
  if (uris.length > 4)
    throw new MeshyError({ message: "Meshy multi-image generation accepts at most 4 reference images" })
  const checked: string[] = []
  for (const uri of uris) checked.push(await publicImageURL(uri))
  if (checked.length === 1) {
    return {
      submitPath: submitPathForKind("image", options),
      fields: { image_url: checked[0] } as Record<string, unknown>,
    }
  }
  return {
    submitPath: submitPathForKind("multi-image", options),
    fields: { image_urls: checked } as Record<string, unknown>,
  }
}

function generationOptionsPayload(input: CreateObjectRequest) {
  const geometryResolution = env("MESHY_GEOMETRY_RESOLUTION")?.toLowerCase()
  if (geometryResolution && !["standard", "2k", "4k"].includes(geometryResolution))
    throw new MeshyError({ message: "MESHY_GEOMETRY_RESOLUTION must be standard, 2k, or 4k" })
  if (input.pbr !== undefined && typeof input.pbr !== "boolean")
    throw new MeshyError({ message: "pbr 必须是布尔值，未提交生成任务" })
  if (input.texture !== undefined && typeof input.texture !== "boolean")
    throw new MeshyError({ message: "texture 必须是布尔值，未提交生成任务" })

  const shouldTexture = input.texture ?? envBool("MESHY_TEXTURE") ?? true
  const enablePbr = input.pbr ?? envBool("MESHY_PBR")
  if (!shouldTexture && enablePbr === true)
    throw new MeshyError({ message: "pbr cannot be true when texture is false" })

  const textureResolution =
    normalizeTextureResolution(input.quality, "quality") ??
    normalizeTextureResolution(env("MESHY_TEXTURE_RESOLUTION"), "MESHY_TEXTURE_RESOLUTION")

  const aiModel = env("MESHY_MODEL") ?? "latest"
  const textureModel = env("MESHY_TEXTURE_MODEL") ?? "meshy-7"

  return {
    ai_model: aiModel,
    should_texture: shouldTexture,
    target_formats: ["glb"],
    ...(geometryResolution ? { geometry_resolution: geometryResolution } : {}),
    ...(shouldTexture
      ? {
          texture_model: textureModel,
          ...(enablePbr !== undefined ? { enable_pbr: enablePbr } : {}),
          ...(textureResolution ? { texture_resolution: textureResolution } : {}),
        }
      : {}),
  }
}

/** 只读配置/输入检查；图像 URL 只沿用既有 URL 安全校验，不提交任务。 */
export async function preflightGeneration(input: CreateObjectRequest, options: GenerateMeshOptions = {}) {
  apiKey(options.apiKey)
  if (
    !input?.input ||
    !["text-to-3d", "image-to-3d"].includes(input.input.mode) ||
    typeof input.input.prompt !== "string" ||
    (input.input.mode === "text-to-3d" && !input.input.prompt.trim())
  )
    throw new MeshyError({ message: "生成模式或提示无效" })
  const resolvedInput = await inputPayload(input, options)
  const target = endpoint(resolvedInput.submitPath, options.baseURL)
  const request: Record<string, unknown> = {
    ...generationOptionsPayload(input),
    ...resolvedInput.fields,
  }
  return { endpoint: target, submitPath: resolvedInput.submitPath, request }
}

export async function generateMesh(input: CreateObjectRequest, options?: GenerateMeshOptions): Promise<GeneratedMesh> {
  const fetcher = options?.fetch ?? fetch
  let submitted: unknown
  let retryAfterMs: number | undefined
  try {
    if (options?.resumeJobId) {
      submitted = { id: options.resumeJobId }
    } else {
      const prepared =
        options?.preparedPayload && options?.submitPath
          ? { submitPath: options.submitPath, request: options.preparedPayload }
          : await preflightGeneration(input, options)
      const response = await callAPI("submit", prepared.submitPath, prepared.request, fetcher, options)
      submitted = response.json
      retryAfterMs = response.retryAfterMs
    }
  } catch (error) {
    if (options?.signal?.aborted) throw cancelledLocally()
    throw error
  }
  const id = jobID(submitted)
  if (!id) {
    const meshURL = fileURL(submitted)
    if (!meshURL)
      throw new MeshyError({ message: "Object generator response did not include a task id or mesh URL" })
    return { meshURL, thumbnailURL: thumbnailURL(submitted), response: submitted }
  }

  await options?.onSubmitted?.(id)
  const pollAttempts = envInt("MESHY_POLL_ATTEMPTS", POLL_ATTEMPTS_DEFAULT, 1, 480)
  const configuredInterval = env("MESHY_POLL_INTERVAL_MS") !== undefined
  const defaultPollIntervalMs = envInt(
    "MESHY_POLL_INTERVAL_MS",
    POLL_INTERVAL_MS_DEFAULT,
    POLL_INTERVAL_MS_MIN,
    POLL_INTERVAL_MS_MAX,
  )
  for (let attempt = 0; attempt < pollAttempts; attempt++) {
    throwIfAborted(options?.signal, id)
    let result: unknown
    let pollRetryAfterMs: number | undefined
    try {
      const response = await callAPI("query", queryPathForTask(id, options), undefined, fetcher, options)
      result = response.json
      pollRetryAfterMs = response.retryAfterMs
    } catch (error) {
      if (options?.signal?.aborted) throw cancelledLocally(id)
      throw error
    }
    if (isFailed(result)) throw new MeshyError({ message: taskFailureMessage(result) })
    if (isDone(result)) {
      const meshURL = fileURL(result)
      if (!meshURL)
        throw new MeshyError({ message: "Completed object generation did not include a mesh URL" })
      return { meshURL, thumbnailURL: thumbnailURL(result), response: result }
    }
    const waitMs = configuredInterval ? defaultPollIntervalMs : (pollRetryAfterMs ?? retryAfterMs ?? defaultPollIntervalMs)
    retryAfterMs = undefined
    await waitForPoll(waitMs, options?.signal, id)
  }
  throw new MeshyError({ message: "Object generation did not finish before poll timeout" })
}

export function extractGeneratedMesh(value: unknown): GeneratedMesh {
  const meshURL = fileURL(value)
  if (!meshURL) throw new MeshyError({ message: "生成结果没有模型URL" })
  return { meshURL, thumbnailURL: thumbnailURL(value), response: value }
}
