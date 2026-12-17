import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runGeneration, type TransferredResult } from "../src/operations.ts"
import { REMOTE_JOB_LOST_CODE, type GeneratedMesh } from "../src/provider.ts"
import { formalGenerationRoute, generationPublicError } from "../../lyapunov-api-client/src/generation.ts"

const API = "https://account.example.invalid"
const ME = { user: { id: "user-meshy-1" } }
const QUOTE = {
  product: "meshy" as const,
  accountId: "user-meshy-1",
  quoteId: "a".repeat(64),
  points: 500,
  unit: "points" as const,
  pricing: "configured-fixed" as const,
  reservationCreated: false as const,
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "meshy-ops-test-"))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test("runGeneration submits via formal route, transfers GLB + thumbnail, and replays by requestId", async () => {
  await withTempDir(async (dataDirectory) => {
    let submitCount = 0
    const fetcher: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
      if (url.pathname === "/v1/me") return Response.json(ME)
      if (url.pathname === "/v1/generation-requests/meshy/req-1")
        return Response.json({ error: "generation_request_not_found" }, { status: 404 })
      if (url.pathname === "/v1/generation-quotes/meshy") return Response.json(QUOTE)
      if (url.pathname === "/openapi/v2/text-to-3d" && init?.method === "POST") {
        submitCount += 1
        return Response.json({ id: "meshy-task-42", status: "PENDING" }, { status: 202 })
      }
      if (url.pathname === "/openapi/v2/tasks/meshy-task-42") {
        return Response.json({
          id: "meshy-task-42",
          status: "SUCCEEDED",
          progress: 100,
          output: {
            model_urls: { glb: "https://203.0.113.7/crate.glb" },
            thumbnail_url: "https://203.0.113.7/crate.png",
          },
        })
      }
      return Response.json({ error: "unexpected", path: url.pathname }, { status: 404 })
    }) as typeof fetch

    const artifactFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith(".glb"))
        return new Response(new Uint8Array([0x67, 0x6c, 0x54, 0x46]), {
          status: 200,
          headers: { "content-type": "model/gltf-binary" },
        })
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "content-type": "image/png" },
      })
    }) as typeof fetch

    const request = {
      requestId: "req-1",
      input: { mode: "text-to-3d" as const, prompt: "A painted wooden crate", referenceImageUri: "" },
      pbr: true,
      texture: true,
    }
    const result = (await runGeneration(request, {
      dataDirectory,
      mode: "formal",
      accountApiUrl: API,
      accountToken: "session-token",
      fetcher,
      artifactFetch,
      allowPaidSubmission: true,
    })) as TransferredResult<GeneratedMesh>

    expect(submitCount).toBe(1)
    expect(result.artifactsFetched).toBe(true)
    expect(result.artifacts.mesh?.bytes).toBe(4)
    expect(result.artifacts.thumbnail?.bytes).toBe(4)
    const meshStat = await stat(result.artifacts.mesh!.localPath)
    expect(meshStat.size).toBe(4)

    // Replaying same requestId + same input returns persisted result without resubmitting
    const replayed = await runGeneration(request, {
      dataDirectory,
      mode: "formal",
      accountApiUrl: API,
      accountToken: "session-token",
      fetcher,
      artifactFetch,
      allowPaidSubmission: true,
    })
    expect(submitCount).toBe(1)
    expect(replayed).toEqual(result)

    // Reusing same requestId with different input fails with GENERATION_REQUEST_ID_CONFLICT
    await expect(
      runGeneration(
        {
          ...request,
          input: { mode: "text-to-3d", prompt: "A completely different robot", referenceImageUri: "" },
        },
        {
          dataDirectory,
          mode: "formal",
          accountApiUrl: API,
          accountToken: "session-token",
          fetcher,
          artifactFetch,
          allowPaidSubmission: true,
        },
      ),
    ).rejects.toThrow("GENERATION_REQUEST_ID_CONFLICT")
  })
})

test("runGeneration persists remote-lost on HTTP 404 and does not re-query on reopen", async () => {
  await withTempDir(async (dataDirectory) => {
    let queryCalls = 0
    const fetcher: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
      if (url.pathname === "/v1/me") return Response.json(ME)
      if (url.pathname === "/v1/generation-requests/meshy/req-lost")
        return Response.json({ error: "generation_request_not_found" }, { status: 404 })
      if (url.pathname === "/openapi/v2/tasks/task-gone") {
        queryCalls += 1
        return Response.json({ type: "not_found", code: "task_not_found", message: "Not found" }, { status: 404 })
      }
      return Response.json({ error: "unexpected" }, { status: 404 })
    }) as typeof fetch

    await expect(
      runGeneration(
        { requestId: "req-lost", resumeJobId: "task-gone" } as never,
        {
          dataDirectory,
          mode: "formal",
          accountApiUrl: API,
          accountToken: "session-token",
          fetcher,
          allowPaidSubmission: true,
        },
      ),
    ).rejects.toThrow(REMOTE_JOB_LOST_CODE)
    expect(queryCalls).toBe(1)

    const saved = JSON.parse(await readFile(join(dataDirectory, "req-lost.json"), "utf8"))
    expect(saved.status).toBe("remote-lost")
    expect(saved.operationId).toBe("task-gone")

    // Cold reopen does not hit provider again
    await expect(
      runGeneration(
        { requestId: "req-lost" } as never,
        {
          dataDirectory,
          mode: "formal",
          accountApiUrl: API,
          accountToken: "session-token",
          fetcher,
          allowPaidSubmission: true,
        },
      ),
    ).rejects.toThrow(REMOTE_JOB_LOST_CODE)
    expect(queryCalls).toBe(1)
  })
})

test("formalGenerationRoute allows Meshy v2 paths and generationPublicError masks provider name", async () => {
  const seenPaths: string[] = []
  const fetcher: typeof fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
    seenPaths.push(url.pathname)
    if (url.pathname === "/v1/me") return Response.json(ME)
    return Response.json({ ok: true })
  }) as typeof fetch

  const route = (await formalGenerationRoute(
    { mode: "formal", accountApiUrl: API, accountToken: "session-token", fetcher },
    "meshy",
    "req-route",
  ))!
  await route.fetcher(API + "/openapi/v2/text-to-3d", { method: "POST" })
  await route.fetcher(API + "/openapi/v2/image-to-3d", { method: "POST" })
  await route.fetcher(API + "/openapi/v2/multi-image-to-3d", { method: "POST" })
  await route.fetcher(API + "/openapi/v2/tasks/abc-123", { method: "GET" })
  expect(seenPaths).toEqual([
    "/v1/me",
    "/openapi/v2/text-to-3d",
    "/openapi/v2/image-to-3d",
    "/openapi/v2/multi-image-to-3d",
    "/openapi/v2/tasks/abc-123",
  ])

  const projected = generationPublicError(new Error("Meshy request failed: 502 Bad Gateway"), "meshy")
  expect(projected.message).not.toMatch(/meshy/i)
  expect(projected.message).toContain("Pontryagin 3D")
})
