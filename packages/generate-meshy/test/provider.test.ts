import { expect, test } from "bun:test"
import {
  generateMesh,
  MESHY_USER_AGENT,
  MeshyError,
  preflightGeneration,
  REMOTE_JOB_LOST_CODE,
  type CreateObjectRequest,
} from "../src/provider.ts"

const textInput = (overrides: Partial<CreateObjectRequest> = {}): CreateObjectRequest => ({
  input: {
    mode: "text-to-3d",
    prompt: "A wooden robotics calibration cube",
    referenceImageUri: "",
  },
  ...overrides,
})

test("preflightGeneration builds Meshy v2 text-to-3d payload with ai_model='latest' and texture_model='meshy-7'", async () => {
  const prepared = await preflightGeneration(textInput({ quality: "detailed", pbr: true, texture: true }), {
    apiKey: "msy_test_key",
  })
  expect(prepared.endpoint).toBe("https://api.meshy.ai/openapi/v2/text-to-3d")
  expect(prepared.submitPath).toBe("/openapi/v2/text-to-3d")
  expect(prepared.request).toEqual({
    ai_model: "latest",
    should_texture: true,
    texture_model: "meshy-7",
    enable_pbr: true,
    texture_resolution: "4k",
    target_formats: ["glb"],
    prompt: "A wooden robotics calibration cube",
  })
})

test("preflightGeneration omits texture fields when texture=false and rejects pbr=true with texture=false", async () => {
  const untextured = await preflightGeneration(textInput({ texture: false }), { apiKey: "msy_test_key" })
  expect(untextured.request).toEqual({
    ai_model: "latest",
    should_texture: false,
    target_formats: ["glb"],
    prompt: "A wooden robotics calibration cube",
  })

  await expect(
    preflightGeneration(textInput({ texture: false, pbr: true }), { apiKey: "msy_test_key" }),
  ).rejects.toThrow("pbr cannot be true when texture is false")
})

test("preflightGeneration routes single image to /openapi/v2/image-to-3d and 2-4 images to /openapi/v2/multi-image-to-3d", async () => {
  const single = await preflightGeneration(
    {
      input: {
        mode: "image-to-3d",
        prompt: "",
        referenceImageUri: "https://203.0.113.10/front.png",
      },
    },
    { apiKey: "msy_test_key" },
  )
  expect(single.submitPath).toBe("/openapi/v2/image-to-3d")
  expect(single.request.image_url).toBe("https://203.0.113.10/front.png")
  expect(single.request.ai_model).toBe("latest")

  const multi = await preflightGeneration(
    {
      input: {
        mode: "image-to-3d",
        prompt: "",
        referenceImageUri: "https://203.0.113.10/front.png",
        referenceImageUris: ["https://203.0.113.10/left.png", "https://203.0.113.10/back.png"],
      },
    },
    { apiKey: "msy_test_key" },
  )
  expect(multi.submitPath).toBe("/openapi/v2/multi-image-to-3d")
  expect(multi.request.image_urls).toEqual([
    "https://203.0.113.10/front.png",
    "https://203.0.113.10/left.png",
    "https://203.0.113.10/back.png",
  ])

  const listOnly = await preflightGeneration(
    {
      input: {
        mode: "image-to-3d",
        prompt: "",
        referenceImageUris: ["https://203.0.113.10/left.png", "https://203.0.113.10/back.png"],
      },
    },
    { apiKey: "msy_test_key" },
  )
  expect(listOnly.submitPath).toBe("/openapi/v2/multi-image-to-3d")
  expect(listOnly.request.image_urls).toEqual(["https://203.0.113.10/left.png", "https://203.0.113.10/back.png"])

  await expect(
    preflightGeneration(
      {
        input: {
          mode: "image-to-3d",
          prompt: "",
          referenceImageUri: "data:image/png;base64,AAAA",
        },
      },
      { apiKey: "msy_test_key" },
    ),
  ).rejects.toThrow("data URL is not supported")

  await expect(
    preflightGeneration(
      {
        input: {
          mode: "image-to-3d",
          prompt: "",
          referenceImageUri: "https://203.0.113.10/1.png",
          referenceImageUris: [
            "https://203.0.113.10/2.png",
            "https://203.0.113.10/3.png",
            "https://203.0.113.10/4.png",
            "https://203.0.113.10/5.png",
          ],
        },
      },
      { apiKey: "msy_test_key" },
    ),
  ).rejects.toThrow("at most 4 reference images")
})

test("generateMesh sends User-Agent, polls /openapi/v2/tasks/{id}, and extracts GLB + thumbnail URLs", async () => {
  const seen: Array<{ url: string; method: string; ua: string | null; auth: string | null; body?: unknown }> = []
  let pollCount = 0
  const prevInterval = process.env.MESHY_POLL_INTERVAL_MS
  process.env.MESHY_POLL_INTERVAL_MS = "1000"
  try {
    const stubFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const headers = new Headers(init?.headers)
      seen.push({
        url,
        method: init?.method ?? "GET",
        ua: headers.get("user-agent"),
        auth: headers.get("authorization"),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      })
      if (url.endsWith("/openapi/v2/text-to-3d")) {
        return Response.json({ id: "task-meshy-1", status: "PENDING" }, { status: 202 })
      }
      if (url.endsWith("/openapi/v2/tasks/task-meshy-1")) {
        pollCount += 1
        if (pollCount === 1) {
          return Response.json({ id: "task-meshy-1", status: "IN_PROGRESS", progress: 50 }, { status: 200 })
        }
        return Response.json(
          {
            id: "task-meshy-1",
            status: "SUCCEEDED",
            progress: 100,
            output: {
              model_urls: { glb: "https://203.0.113.7/model.glb" },
              thumbnail_url: "https://203.0.113.7/thumb.png",
            },
          },
          { status: 200 },
        )
      }
      return Response.json({ code: "route_not_found", message: "unexpected url" }, { status: 404 })
    }) as typeof fetch

    const submitted: string[] = []
    const mesh = await generateMesh(textInput(), {
      apiKey: "msy_test_key",
      fetch: stubFetch,
      onSubmitted: async (id) => {
        submitted.push(id)
      },
    })
    expect(submitted).toEqual(["task-meshy-1"])
    expect(mesh.meshURL).toBe("https://203.0.113.7/model.glb")
    expect(mesh.thumbnailURL).toBe("https://203.0.113.7/thumb.png")
    expect(seen).toHaveLength(3)
    for (const req of seen) {
      expect(req.ua).toBe(MESHY_USER_AGENT)
      expect(req.auth).toBe("Bearer msy_test_key")
    }
    expect(seen[0]!.method).toBe("POST")
    expect((seen[0]!.body as Record<string, unknown>).ai_model).toBe("latest")
  } finally {
    if (prevInterval === undefined) delete process.env.MESHY_POLL_INTERVAL_MS
    else process.env.MESHY_POLL_INTERVAL_MS = prevInterval
  }
})

test("generateMesh maps HTTP 404 on query to REMOTE_JOB_LOST_CODE and surfaces FAILED task_error", async () => {
  const notFoundFetch = (async () =>
    Response.json({ type: "not_found", code: "task_not_found", message: "Task does not exist" }, { status: 404 })) as unknown as typeof fetch

  let caught: unknown
  try {
    await generateMesh(textInput(), { apiKey: "msy_test_key", resumeJobId: "missing-id", fetch: notFoundFetch })
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(MeshyError)
  expect((caught as MeshyError).code).toBe(REMOTE_JOB_LOST_CODE)

  const failedFetch = (async () =>
    Response.json(
      {
        id: "failed-id",
        status: "FAILED",
        task_error: { type: "internal_error", code: "generation_failed", message: "Mesh generation failed" },
      },
      { status: 200 },
    )) as unknown as typeof fetch

  await expect(
    generateMesh(textInput(), { apiKey: "msy_test_key", resumeJobId: "failed-id", fetch: failedFetch }),
  ).rejects.toThrow("[generation_failed] Mesh generation failed")
})

test("generateMesh marks local AbortSignal cancellation with submissionConfirmed", async () => {
  const controller = new AbortController()
  const stubFetch: typeof fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith("/openapi/v2/text-to-3d")) {
      return Response.json({ id: "task-abort-1", status: "PENDING" }, { status: 202 })
    }
    controller.abort()
    return Response.json({ id: "task-abort-1", status: "IN_PROGRESS", progress: 10 }, { status: 200 })
  }) as typeof fetch

  let caught: unknown
  try {
    await generateMesh(textInput(), { apiKey: "msy_test_key", fetch: stubFetch, signal: controller.signal })
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(MeshyError)
  expect((caught as MeshyError).code).toBe("GENERATION_CANCELLED_LOCAL")
  expect((caught as MeshyError).cancellation).toEqual({
    scope: "local",
    remoteStopRequested: false,
    remoteMayStillRun: true,
    submissionConfirmed: true,
    operationId: "task-abort-1",
  })
})
