/**
 * 隔离启动的环境搬运合同（Meshy 侧）：`script/profile.ts` 的 `backendEnvironment` 在
 * `isolated:true` 时只搬运插件声明过的键名（`MESHY_DEVELOPER_ENV_KEYS`）。
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { backendEnvironment } from "../../../script/profile.ts"
import { runtimePaths } from "../../lyapunov-product-bundle/src/runtime-paths.ts"
import { MESHY_DEVELOPER_ENV_KEYS } from "../src/provider.ts"

const CONFIGURED = {
  MESHY_API_KEY: "placeholder-meshy-key",
  MESHY_API_BASE_URL: "http://127.0.0.1:9/substitute",
  MESHY_TEXT_SUBMIT_PATH: "/placeholder/text",
  MESHY_IMAGE_SUBMIT_PATH: "/placeholder/image",
  MESHY_MULTI_IMAGE_SUBMIT_PATH: "/placeholder/multi-image",
  MESHY_QUERY_PATH: "/placeholder/tasks/",
  MESHY_MODEL: "latest",
  MESHY_TEXTURE_MODEL: "meshy-7",
  MESHY_TEXTURE_RESOLUTION: "4k",
  MESHY_GEOMETRY_RESOLUTION: "2k",
  MESHY_PBR: "1",
  MESHY_TEXTURE: "1",
  MESHY_POLL_ATTEMPTS: "3",
  MESHY_POLL_INTERVAL_MS: "1500",
  MESHY_REFERENCE_IMAGE_HOSTS: ".placeholder.invalid",
  OBJECT_GENERATOR_ALLOW_PRIVATE_ASSET_URLS: "1",
} as const

const OUTSIDE = {
  OTHER_PROVIDER_API_KEY: "placeholder-other-key",
  LYAPUNOV_UNRELATED_TEST_VALUE: "placeholder-unrelated",
  SSH_AUTH_SOCK: "/tmp/placeholder-agent.sock",
} as const

async function withPaths<T>(body: (paths: ReturnType<typeof runtimePaths>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "meshy-env-forwarding-"))
  try {
    return await body(runtimePaths({ mode: "developer", root }))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const presence = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(MESHY_DEVELOPER_ENV_KEYS.map((key) => [key, env[key] !== undefined]))

test("隔离 developer：Meshy 声明清单里的配置逐个到达子环境", async () => {
  await withPaths(async (paths) => {
    const env = await backendEnvironment("developer", paths, { isolated: true, parent: { ...CONFIGURED } })
    assert.deepEqual(presence(env), Object.fromEntries(MESHY_DEVELOPER_ENV_KEYS.map((key) => [key, true])))
    for (const key of MESHY_DEVELOPER_ENV_KEYS) assert.equal(env[key], CONFIGURED[key], key)
  })
})

test("隔离 developer：清单外的父环境变量与凭据路径不被透传，HOME/XDG 仍隔离", async () => {
  await withPaths(async (paths) => {
    const env = await backendEnvironment("developer", paths, {
      isolated: true,
      parent: { ...CONFIGURED, ...OUTSIDE, HOME: "/home/placeholder", XDG_CONFIG_HOME: "/home/placeholder/.config" },
    })
    for (const key of Object.keys(OUTSIDE)) assert.equal(env[key], undefined, `${key} 不该进隔离环境`)
    const privateRoot = join(paths.root, "private")
    assert.equal(env.HOME, privateRoot)
    assert.equal(env.XDG_CONFIG_HOME, join(privateRoot, "config"))
  })
})

test("隔离 developer：父进程没配的键不会凭空出现", async () => {
  await withPaths(async (paths) => {
    const env = await backendEnvironment("developer", paths, { isolated: true, parent: { PATH: process.env.PATH } })
    assert.deepEqual(presence(env), Object.fromEntries(MESHY_DEVELOPER_ENV_KEYS.map((key) => [key, false])))
  })
})

test("正式模式：供应商键一个都不搬（走中央账户网关）", async () => {
  await withPaths(async (paths) => {
    const account = { token: "placeholder-account-token", apiUrl: "https://account.invalid", me: { user: { id: "user-1" } } }
    const formalPaths = runtimePaths({ mode: "formal", root: paths.root, accountId: "user-1" })
    const env = await backendEnvironment("formal", formalPaths, {
      account: account as never,
      isolated: true,
      parent: { ...CONFIGURED },
    })
    assert.deepEqual(presence(env), Object.fromEntries(MESHY_DEVELOPER_ENV_KEYS.map((key) => [key, false])))
  })
})

test("声明清单与 provider.ts 的读取处一一对应（防清单漂移）", async () => {
  const source = await readFile(new URL("../src/provider.ts", import.meta.url), "utf8")
  const read = new Set(
    [...source.matchAll(/\b(?:env|envInt|envBool|requiredEnv|allowedHostsFromEnv)\(\s*"([A-Z0-9_]+)"/g)].map(
      (match) => match[1]!,
    ),
  )
  const TRANSITIVE = ["OBJECT_GENERATOR_ALLOW_PRIVATE_ASSET_URLS"]
  assert.deepEqual([...read, ...TRANSITIVE].sort(), [...MESHY_DEVELOPER_ENV_KEYS].sort())
})
