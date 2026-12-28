/** 重建模块共用的隔离进程、取消和固定依赖安装。 */
import { HF_MIRROR, huggingFaceEndpoint, pythonIndexes, type DownloadRegion } from "./download-endpoints.ts"
import { spawn } from "node:child_process"
import { lstat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"

export type ReconstructionHooks = {
  signal: AbortSignal
  progress: (fraction: number, detail: string) => void
}
export const interpreter = (dir: string) => join(dir, "bin/python")
export const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export async function exists(path: string) {
  try { await lstat(path); return true }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e }
}

// A detached group lets cancellation reach ffmpeg and any installer subprocesses.
// Await close before cleaning up the staging directory.
export async function run(command: string, args: string[], signal: AbortSignal, onLine?: (line: string) => void, runtime?: { cwd?: string; env?: NodeJS.ProcessEnv; region?: DownloadRegion }) {
  signal.throwIfAborted()
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
    HF_ENDPOINT: runtime?.region === undefined ? HF_MIRROR : huggingFaceEndpoint(runtime.region),
    PIP_CONFIG_FILE: "/dev/null",
    OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "4", CUDA_VISIBLE_DEVICES: "",
  }
  for (const key of ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "UV_CACHE_DIR"]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const child = spawn(command, args, { env: runtime?.env ?? env, cwd: runtime?.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] })
  let stderr = ""
  let failure: Error | undefined
  const stop = () => {
    if (!child.pid) return
    try { process.kill(-child.pid, "SIGKILL") }
    catch { child.kill("SIGKILL") }
  }
  signal.addEventListener("abort", stop, { once: true })
  try {
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000) })
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on("line", (line) => {
      if (failure || signal.aborted) return
      try { onLine?.(line) }
      catch (e) { failure = new Error(message(e)); stop() }
    })
    const code = await new Promise<number | null>((done, reject) => {
      child.once("error", reject)
      child.once("close", done)
    })
    signal.throwIfAborted()
    if (failure) throw failure
    if (code !== 0) throw new Error(`${command} 运行失败 (${code}) ${stderr.trim()}`)
  } finally {
    signal.removeEventListener("abort", stop)
  }
}

/** 仅在索引缺包或网络故障时换同地区镜像。校验与本地错误立即返回。 */
function indexUnavailable(error: unknown) {
  const detail = message(error)
  return !/hash|checksum|certificate|permission denied|no space left/i.test(detail) &&
    /timed? ?out|temporar(?:y|ily)|network is unreachable|connection (?:closed|reset|refused)|dns error|name resolution|failed to fetch|no matching distribution|not found in the package registry|(?:HTTP|status|error)[^\n]{0,30}\b(?:403|404|408|429|5\d\d)\b/i.test(detail)
}

export async function installWheels(staging: string, target: string, wheels: string,
  packages: string, { signal, progress }: ReconstructionHooks,
  region: DownloadRegion = "en_US", pythonVersion: "3.12" | "3.13" = "3.12") {
  signal.throwIfAborted()
  const indexes = pythonIndexes(region)
  const invoke = (command: string, args: string[]) => run(command, args, signal, undefined, { region })
  const lock = join(staging, "requirements.txt")
  await writeFile(lock, wheels, { flag: "wx", mode: 0o600, signal })
  progress(0.1, "创建独立 Python " + pythonVersion + " 环境")
  let uv = true
  try { await invoke("uv", ["--version"]) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    uv = false
  }
  if (uv) {
    await invoke("uv", ["--no-config", "venv", "--no-python-downloads", "--relocatable",
      "--python", pythonVersion, target])
  } else {
    await invoke("python" + pythonVersion, ["-I", "-m", "venv", target])
  }
  for (const [i, index] of indexes.entries()) {
    signal.throwIfAborted()
    const host = new URL(index).hostname
    progress(0.3, (i ? "切换同地区镜像 " : "从 ") + host + " 安装并校验 " + packages)
    const args = ["--index-url", index, "--require-hashes", "--only-binary", ":all:", "--no-deps", "-r", lock]
    try {
      if (uv) {
        await invoke("uv", ["--no-config", "pip", "install", "--python", interpreter(target), ...args])
      } else {
        await invoke(interpreter(target), ["-I", "-m", "pip", "--isolated", "--disable-pip-version-check", "install", ...args])
      }
      return
    } catch (error) {
      signal.throwIfAborted()
      if (i + 1 === indexes.length || !indexUnavailable(error))
        throw Error(host + " 安装 " + packages + " 失败：" + message(error))
    }
  }
}
