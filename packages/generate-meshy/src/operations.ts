import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { createHash } from "node:crypto"
import {
  generateMesh,
  extractGeneratedMesh,
  type CancellationReport,
  type CreateObjectRequest,
  preflightGeneration,
  REMOTE_JOB_LOST_CODE,
} from "./provider.ts"
import { allowPrivateAssetURLs } from "../../generate-hunyuan/src/url-safety.ts"
import { transferArtifacts } from "../../generate-hunyuan/src/artifact-transfer.ts"
import { createJobRecordPersister } from "../../generate-hunyuan/src/job-record.ts"
import { formalGenerationRoute, type GenerationRoutingOptions } from "@lyapunov/api-client/generation"
import { canonical, type GenerationAuthorizer } from "@lyapunov/api-client/generation-approval"

export type { CancellationReport }

/**
 * 作业状态：submitting/resuming/running 进行中；completed 终态（本地已完成资产仍可用）；
 * cancelled-local 本地取消（远端可能仍在运行）；interrupted 可重试中断（网络/查询临时失败）；
 * remote-lost 供应商明确任务不存在（HTTP 404 / task_not_found）的自动恢复终态：
 * 保留 operationId，冷重开不再自动查询远端、也不会重新提交收费任务；用户可显式重试恢复。
 */
export interface JobRecord {
  operationId?: string
  status: string
  result?: unknown
  updatedAt: string
  error?: string
  mode?: "formal" | "developer"
  accountId?: string
  apiUrl?: string
  serverRequestId?: string
  requestFingerprint?: string
  cancellation?: CancellationReport | null
}

export interface GenerationOptions extends GenerationRoutingOptions {
  dataDirectory: string
  allowPaidSubmission?: boolean
  authorizeSubmission?: GenerationAuthorizer
  prepareOnly?: boolean
  artifactFetch?: typeof fetch
}

function remoteJobLostError(message: string, cause?: unknown) {
  const error = cause === undefined ? new Error(message) : new Error(message, { cause })
  ;(error as { code?: string }).code = REMOTE_JOB_LOST_CODE
  return error
}

function remoteJobLostMessage(input: { operationId?: string; detail: string; reopened: boolean }) {
  const job = input.operationId ? `远端作业 ${input.operationId}` : "远端作业（作业ID未记录）"
  const detail = input.detail.startsWith(REMOTE_JOB_LOST_CODE + ": ")
    ? input.detail.slice(REMOTE_JOB_LOST_CODE.length + 2)
    : input.detail
  return input.reopened
    ? `GENERATION_REMOTE_JOB_LOST: 记录已是终态 remote-lost（${job} 已被供应商确认为不存在）；本次未重新查询供应商、未提交新任务。本产品不会自动重试该作业；如用户判断需要，可显式重试恢复（只重新查询该作业，不会提交新任务）。本地已完成的生成资产不受影响；如需再次生成，请按正常生成流程发起新的生成请求（仍会走既有确认）。原记录：${detail}`
    : `GENERATION_REMOTE_JOB_LOST: ${job} 已被供应商确认为不存在；本产品据此把自动恢复记为终态 remote-lost——不再自动重查远端，也不会在没有新确认的情况下重新提交收费任务。本地已完成的生成资产不受影响；如需再次生成，请按正常生成流程发起新的生成请求（仍会走既有确认）。供应商信息：${detail}`
}

function requestFingerprint(input: CreateObjectRequest) {
  const { mode, prompt, referenceImageUri, referenceImageUris } = input?.input ?? {}
  return createHash("sha256")
    .update(
      JSON.stringify(
        canonical({
          mode: mode ?? null,
          prompt: prompt ?? null,
          referenceImageUri: referenceImageUri ?? null,
          referenceImageUris: referenceImageUris ?? [],
          quality: input?.quality ?? null,
          ...(input.pbr !== undefined ? { pbr: input.pbr } : {}),
          ...(input.texture !== undefined ? { texture: input.texture } : {}),
        }),
      ),
    )
    .digest("hex")
}

const RECOVERY_ONLY_KEYS = new Set(["requestId", "resumeJobId"])

function hasRequestInput(input: CreateObjectRequest) {
  const value = input?.input
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).some((item) => item !== undefined)
  )
    return true
  return Object.keys(input ?? {}).some((key) => key !== "input" && !RECOVERY_ONLY_KEYS.has(key))
}

function payloadFingerprint(payload: Record<string, unknown>) {
  return createHash("sha256")
    .update(JSON.stringify(canonical(JSON.parse(JSON.stringify(payload)))))
    .digest("hex")
}

function requestIdConflict(where: string, record?: JobRecord) {
  return new Error(
    "GENERATION_REQUEST_ID_CONFLICT: 这个 requestId 已经用于另一次不同的 3D 生成请求（模式/提示词/参考图/质量参数不同），" +
      `${where}的输入对不上；请为新的请求换一个 requestId——同一次身份不会返回上一次的模型。` +
      "如果只是想取回该 requestId 原来生成的结果，请只给 requestId（不要带 input）再调用一次。" +
      (record ? ` 原记录：${record.status}${record.operationId ? ` / 作业 ${record.operationId}` : ""}` : ""),
  )
}

function inputUnverified(reason: string) {
  return new Error(
    `GENERATION_INPUT_UNVERIFIED: 这次带了新输入，但无法确认它与该 requestId 原有请求是同一次（${reason}）；` +
      "为避免把上一次的结果当成这一次的，本次既不提交也不回放。只想取回该 requestId 原来生成的结果时，请只给 requestId（不要带 input）再调用一次。",
  )
}

export { transferArtifacts } from "../../generate-hunyuan/src/artifact-transfer.ts"
export type {
  ArtifactTransfer,
  ArtifactTransferOptions,
  GenerationArtifacts,
  TransferredResult,
} from "../../generate-hunyuan/src/artifact-transfer.ts"

export async function runGeneration(
  input: CreateObjectRequest & { resumeJobId?: string } & { requestId: string },
  options: GenerationOptions,
) {
  if (typeof input.requestId !== "string" || !/^[\w-]+$/.test(input.requestId))
    throw new Error("INVALID_REQUEST_ID")
  const route = await formalGenerationRoute(options, "meshy", input.requestId)
  await mkdir(options.dataDirectory, { recursive: true })
  const file = join(options.dataDirectory, input.requestId + ".json")
  let record: JobRecord | undefined
  try {
    record = JSON.parse(await readFile(file, "utf8"))
  } catch (error: any) {
    if (error.code !== "ENOENT") throw error
  }
  if (
    route &&
    record &&
    (record.mode !== "formal" || record.accountId !== route.accountId || record.apiUrl !== route.apiUrl)
  )
    throw new Error("GENERATION_ACCOUNT_MISMATCH: 该记录未绑定当前正式账户和中央API")
  if (!route && record?.mode === "formal") throw new Error("GENERATION_MODE_MISMATCH: 开发模式不能读取正式生成记录")

  const hasInput = hasRequestInput(input)
  const fingerprint = hasInput ? requestFingerprint(input) : record?.requestFingerprint
  if (hasInput && record?.requestFingerprint && record.requestFingerprint !== fingerprint)
    throw requestIdConflict("这份本地记录", record)
  if (hasInput && record && !record.requestFingerprint)
    throw inputUnverified("这份本地记录没有保存原请求的输入指纹")
  if (record?.status === "completed" && record.result !== undefined) return record.result
  if (record?.status === "remote-lost")
    throw remoteJobLostError(
      remoteJobLostMessage({
        operationId: record.operationId,
        detail: record.error ?? "（记录未保存供应商错误）",
        reopened: true,
      }),
    )

  const recovered = await route?.lookup()
  if (hasInput && recovered) {
    let identity: Awaited<ReturnType<typeof preflightGeneration>>
    try {
      identity = await preflightGeneration(
        input,
        route ? { apiKey: route.token, baseURL: route.providerBaseUrl } : {},
      )
    } catch (error) {
      throw inputUnverified(error instanceof Error ? error.message : String(error))
    }
    const stored = recovered.requestFingerprint
    if (typeof stored !== "string" || !/^[a-f0-9]{64}$/.test(stored))
      throw inputUnverified("中央服务那条记录没有保存请求指纹，无法据此核对")
    if (stored !== payloadFingerprint(identity.request)) throw requestIdConflict("中央服务上这条请求")
  }
  if (recovered?.status === "failed")
    throw new Error("GENERATION_FAILED: " + (recovered.error ?? "供应商任务已失败"))
  let operationId = recovered?.operationId ?? record?.operationId ?? input.resumeJobId
  if (recovered && !operationId && recovered.status !== "succeeded")
    throw new Error("SUBMISSION_UNCERTAIN: " + recovered.status + " " + (recovered.error ?? ""))
  if (
    record?.status === "completed" &&
    record.result === undefined &&
    !operationId &&
    recovered?.status !== "succeeded"
  )
    throw new Error(
      "GENERATION_RESULT_MISSING: 本地记录为 completed 但缺少结果，且没有可恢复的供应商作业ID；" +
        "不会重新提交收费任务。请在供应商侧确认该作业状态后按新的生成请求发起。",
    )
  if (
    record &&
    !operationId &&
    ["submitting", "resuming", "running", "cancelled-local", "interrupted"].includes(record.status)
  )
    throw new Error("SUBMISSION_UNCERTAIN: 本地记录没有可恢复的供应商作业ID，禁止重新提交收费任务")
  if (!route && !operationId && record)
    throw new Error("SUBMISSION_UNCERTAIN: 供应商作业ID未知，不能重新发起收费任务")

  let prepared: Awaited<ReturnType<typeof preflightGeneration>> | undefined
  if (!operationId && !recovered) {
    try {
      prepared = await preflightGeneration(
        input,
        route ? { apiKey: route.token, baseURL: route.providerBaseUrl } : {},
      )
    } catch (error) {
      throw new Error("GENERATION_BLOCKED: " + (error instanceof Error ? error.message : String(error)), {
        cause: error,
      })
    }
    let quote: Awaited<ReturnType<NonNullable<typeof route>["quote"]>> | undefined
    try {
      quote = await route?.quote()
    } catch (error) {
      throw new Error("GENERATION_BLOCKED: " + (error instanceof Error ? error.message : String(error)), {
        cause: error,
      })
    }
    if (!options.allowPaidSubmission) {
      if (!options.authorizeSubmission)
        throw new Error("PROVIDER_UNAVAILABLE: 未授权收费提交；可以恢复既有任务")
      await options.authorizeSubmission(
        {
          product: "meshy",
          requestId: input.requestId,
          mode: route ? "formal" : "developer",
          accountId: route?.accountId ?? "developer",
          apiUrl: route?.apiUrl ?? prepared.endpoint,
          request: prepared.request,
          quote,
        },
        options.signal,
      )
    }
    if (quote) route!.useQuote(quote)
  }
  if (options.prepareOnly)
    return { prepared: true, requestId: input.requestId, recovering: !!operationId || !!recovered }

  const binding: Partial<JobRecord> = route
    ? {
        mode: "formal",
        accountId: route.accountId,
        apiUrl: route.apiUrl,
        ...(recovered ? { serverRequestId: recovered.serverRequestId } : {}),
      }
    : { mode: "developer" }

  const persist = createJobRecordPersister<JobRecord>({
    file,
    binding,
    read: () => record,
    write: (value) => {
      record = value
    },
  })

  if (!record) {
    record = {
      ...binding,
      status: operationId ? "resuming" : "submitting",
      requestFingerprint: fingerprint,
      ...(operationId ? { operationId } : {}),
      updatedAt: new Date().toISOString(),
    }
    try {
      await writeFile(file, JSON.stringify(record), { mode: 0o600, flag: "wx" })
    } catch (error: any) {
      if (error.code === "EEXIST") throw new Error("GENERATION_ALREADY_RUNNING: 同requestId已开始")
      throw error
    }
  }
  await persist({
    status: operationId ? "resuming" : "submitting",
    cancellation: null,
    requestFingerprint: fingerprint,
    ...(operationId ? { operationId } : {}),
  })
  try {
    const result =
      recovered?.status === "succeeded" && !operationId
        ? extractGeneratedMesh(recovered.response)
        : await generateMesh(input, {
            resumeJobId: operationId,
            preparedPayload: prepared?.request,
            submitPath: prepared?.submitPath,
            signal: options.signal,
            ...(route
              ? {
                  apiKey: route.token,
                  baseURL: route.providerBaseUrl,
                  fetch: route.fetcher,
                }
              : {}),
            onSubmitted: async (id) => {
              await persist({ operationId: id, status: "running" })
            },
          })
    const transferred = await transferArtifacts(result, {
      dataDirectory: options.dataDirectory,
      requestId: input.requestId,
      allowPrivate: allowPrivateAssetURLs(),
      ...(options.artifactFetch ? { fetch: options.artifactFetch } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    await persist({ status: "completed", result: transferred })
    return transferred
  } catch (error) {
    const cancelledLocally = options.signal?.aborted === true
    const persistedOperationId = record?.operationId ?? operationId
    if (!cancelledLocally && (error as { code?: string } | undefined)?.code === REMOTE_JOB_LOST_CODE) {
      const failure = remoteJobLostError(
        remoteJobLostMessage({
          operationId: persistedOperationId,
          detail: error instanceof Error ? error.message : String(error),
          reopened: false,
        }),
        error,
      )
      await persist({
        status: "remote-lost",
        error: failure.message,
        ...(persistedOperationId ? { operationId: persistedOperationId } : {}),
      })
      throw failure
    }
    await persist({
      status: cancelledLocally ? "cancelled-local" : "interrupted",
      error: error instanceof Error ? error.message : String(error),
      ...(cancelledLocally
        ? {
            cancellation:
              (error as { cancellation?: CancellationReport } | undefined)?.cancellation ??
              ({
                scope: "local",
                remoteStopRequested: false,
                remoteMayStillRun: true,
                submissionConfirmed: persistedOperationId !== undefined,
                ...(persistedOperationId ? { operationId: persistedOperationId } : {}),
              } satisfies CancellationReport),
          }
        : {}),
    })
    throw error
  }
}
