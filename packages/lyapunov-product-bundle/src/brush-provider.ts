/** 显式安装的外部 Brush v0.3.0（Apache-2.0）。检查不联网、不启动 GPU。 */
import {BRUSH_ARCHIVE as archive, brushArchiveUrl, type DownloadRegion} from "./download-endpoints.ts"
import {spawn} from "node:child_process"
import {createHash} from "node:crypto"
import {constants, createReadStream, existsSync} from "node:fs"
import {access, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile, chmod} from "node:fs/promises"
import {dirname, isAbsolute, join, resolve} from "node:path"

type Hooks = {signal: AbortSignal; progress: (fraction: number, detail: string) => void}
const prefix = "brush-app-x86_64-unknown-linux-gnu"
const archiveBytes = 44242224
const archiveSha = "4f0f9a8785d1951c62df26aae247c02c5bba32b00f40b06df4e1c9b867399e20"
const binarySha = "13d28ee06a388bc4e987774e890b594d60a75bba26064e82b4ee338a78f158a4"
const licenseSha = "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"
const systemEnv = {PATH: "/usr/bin:/bin", LANG: "C.UTF-8"}

function supported() {
  if (process.platform !== "linux" || process.arch !== "x64") throw Error("Brush v0.3.0 仅支持 Linux x64")
}
function absolute(path: string) {
  if (!isAbsolute(path) || resolve(path) !== path || path === "/") throw Error("Brush 需要规范的本地绝对路径")
}
async function directory(path: string, create = false) {
  absolute(path)
  // 先确认已有祖先，禁止通过链接在其它位置建目录。
  if (create) {
    let ancestor = path
    while (!existsSync(ancestor)) ancestor = dirname(ancestor)
    if (await realpath(ancestor) !== ancestor) throw Error("目录包含符号链接")
    await mkdir(path, {recursive: true, mode: 0o700})
  }
  const stat = await lstat(path)
  if (!stat.isDirectory() || await realpath(path) !== path || stat.uid !== process.getuid!() || stat.mode & 2)
    throw Error("Brush 目录必须属于当前用户，且不能是链接或允许任意用户写入")
}
async function regular(path: string) {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid!() || stat.mode & 2)
    throw Error("Brush 拒绝链接或不受信任的文件")
  return stat.size
}
async function check(path: string, size: number, expected: string, signal?: AbortSignal) {
  if (await regular(path) !== size) throw Error("Brush 文件长度错误")
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path, {highWaterMark: 1024 * 1024})) {
    signal?.throwIfAborted()
    hash.update(chunk)
  }
  if (hash.digest("hex") !== expected) throw Error("Brush SHA-256 校验失败")
}
async function verify(dir: string, signal?: AbortSignal) {
  await directory(dir)
  await check(join(dir, "LICENSE"), 11358, licenseSha, signal)
  await check(join(dir, "brush_app"), 170938912, binarySha, signal)
  await access(join(dir, "brush_app"), constants.X_OK)
}
export async function brushStatus(root: string): Promise<{installed: boolean; binary: string; reason?: string}> {
  const binary = join(root, "brush-v0.3.0", "brush_app")
  try {
    supported()
    await directory(root)
    await verify(dirname(binary))
    return {installed: true, binary}
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code === "ENOENT" ? "Brush 未安装或文件不完整" : String(err)
    return {installed: false, binary, reason}
  }
}

// 保留有界诊断。收到取消后等待实际退出，避免后台进程继续写文件。
async function run(cmd: string, args: string[], cwd: string, signal: AbortSignal,
                   env: NodeJS.ProcessEnv = systemEnv, onLog?: (text: string) => void) {
  signal.throwIfAborted()
  await new Promise<void>((done, fail) => {
    const child = spawn(cmd, args, {cwd, env, stdio: ["ignore", "pipe", "pipe"]})
    let tail = ""
    let timer: ReturnType<typeof setTimeout> | undefined
    function cancel() {
      child.kill("SIGTERM")
      timer = setTimeout(() => child.kill("SIGKILL"), 2000)
    }
    signal.addEventListener("abort", cancel, {once: true})
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {
      tail = (tail + chunk.toString()).slice(-2048)
      onLog?.(tail)
    })
    child.once("error", fail)
    child.once("close", (code, why) => {
      signal.removeEventListener("abort", cancel)
      clearTimeout(timer)
      if (signal.aborted) fail(signal.reason)
      else if (code !== 0) fail(Error(`Brush 子进程失败（${code ?? why}） ${tail}`))
      else done()
    })
  })
}

async function download(hooks: Hooks, url: string) {
  const {signal, progress} = hooks
  const options = {signal, redirect: "manual", credentials: "omit"} as const
  let response = await fetch(url, options)
  if (response.status === 302) {
    const target = new URL(response.headers.get("location") ?? "")
    await response.body?.cancel()
    if (target.origin !== "https://release-assets.githubusercontent.com" || target.username || target.password)
      throw Error("Brush 资产重定向来源不受信任")
    response = await fetch(target, options)
  }
  if (response.status !== 200 || !response.body) throw Error(`Brush 下载失败 HTTP ${response.status}`)
  const data = Buffer.alloc(archiveBytes)
  let offset = 0
  for await (const chunk of response.body) {
    signal.throwIfAborted()
    if (offset + chunk.length > data.length) throw Error("Brush 下载超过预期大小")
    data.set(chunk, offset)
    offset += chunk.length
    progress(0.8 * offset / data.length, "下载 Brush v0.3.0")
  }
  if (offset !== archiveBytes) throw Error("Brush 下载不完整")
  return data
}

export async function brushInstall(root: string, hooks: Hooks, region: DownloadRegion = "en_US"): Promise<void> {
  const {signal, progress} = hooks
  signal.throwIfAborted()
  supported()
  const url = brushArchiveUrl(region)
  await directory(root, true)
  const dest = join(root, "brush-v0.3.0")
  if (await lstat(dest).catch(err => { if (err.code !== "ENOENT") throw err })) {
    await verify(dest, signal)
    progress(1, "Brush 已安装并通过校验")
    return
  }
  const stage = await mkdtemp(join(root, ".brush-"))
  try {
    const local = join(root, archive)
    const file = join(stage, archive)
    const available = await lstat(local).catch(err => { if (err.code !== "ENOENT") throw err })
    if (available && await regular(local) !== archiveBytes) throw Error("Brush 缓存长度错误")
    const data = available ? await readFile(local, {signal}) : await download(hooks, url)
    signal.throwIfAborted()
    if (createHash("sha256").update(data).digest("hex") !== archiveSha) throw Error("Brush 压缩包 SHA-256 校验失败")
    await writeFile(file, data, {flag: "wx", mode: 0o600, signal})
    progress(0.82, "解压并核验 Brush 与许可证")
    const pkg = join(stage, "package")
    await mkdir(pkg, {mode: 0o700})
    // 固定摘要的官方包仅取两个已知普通成员；不继承 TAR_OPTIONS 或 XZ_OPT。
    await run("/usr/bin/tar", ["-xJf", file, "--no-same-owner", "--no-same-permissions",
      "--strip-components=1", "--", prefix + "/brush_app", prefix + "/LICENSE"], pkg, signal)
    await regular(join(pkg, "brush_app"))
    await chmod(join(pkg, "brush_app"), 0o700)
    await verify(pkg, signal)
    // 同一文件系统原子发布。不同版本的 mv -n 冲突退出码不同。
    try {
      await run("/usr/bin/mv", ["-nT", "--", pkg, dest], stage, signal)
    } catch (err) {
      signal.throwIfAborted()
      if (existsSync(dest) && existsSync(pkg)) throw Error("Brush 目标目录已存在，未覆盖")
      throw err
    }
    if (existsSync(pkg)) throw Error("Brush 目标目录已存在，未覆盖")
    progress(1, "Brush 已安装并通过校验")
  } finally {
    await rm(stage, {recursive: true, force: true})
  }
}

export async function validateGaussianPly(path: string, signal: AbortSignal) {
  const size = await regular(path)
  const file = await open(path, "r")
  try {
    const buf = Buffer.alloc(1024 * 1024)
    const {bytesRead} = await file.read(buf, 0, 8192, 0)
    const end = buf.subarray(0, bytesRead).indexOf("end_header\n")
    const header = buf.toString("ascii", 0, Math.max(0, end))
    const count = Number(/^element vertex (\d+)$/m.exec(header)?.[1])
    const props = [...header.matchAll(/^property float (\w+)$/gm)].map(m => m[1])
    const required = ["x","y","z","opacity","f_dc_0","f_dc_1","f_dc_2","scale_0","scale_1","scale_2","rot_0","rot_1","rot_2","rot_3"]
    let pos = end + "end_header\n".length
    if (end < 0 || !header.startsWith("ply\nformat binary_little_endian 1.0\n") ||
        !Number.isSafeInteger(count) || count < 1 || new Set(props).size !== props.length ||
        !required.every(p => props.includes(p)) || size !== pos + count * props.length * 4)
      throw Error("高斯 PLY 头或文件长度无效")
    while (pos < size) {
      signal.throwIfAborted()
      const n = Math.min(size - pos, buf.length)
      if ((await file.read(buf, 0, n, pos)).bytesRead !== n) throw Error("高斯 PLY 数据截断")
      for (const x of new Float32Array(buf.buffer, buf.byteOffset, n / 4))
        if (!Number.isFinite(x)) throw Error("高斯 PLY 存在非有限数值")
      pos += n
    }
    return count
  } finally { await file.close() }
}

export const validateBrushPly = validateGaussianPly

export async function brushTrain(root: string, dataset: string, output: string,
  options: {steps: number; maxWidth: number; maxGaussians: number}, hooks: Hooks): Promise<string> {
  const {steps, maxWidth, maxGaussians} = options
  const {signal, progress} = hooks
  signal.throwIfAborted()
  supported()
  absolute(output)
  if (![steps, maxWidth, maxGaussians].every(n => Number.isSafeInteger(n) && n > 0 && n <= 0xffffffff))
    throw Error("Brush 步数、分辨率和高斯数量必须为有效正整数")
  await directory(root)
  await directory(dataset)
  if (output.startsWith(dataset + "/")) throw Error("输出目录不能位于输入数据集中")
  const dir = join(root, "brush-v0.3.0")
  await verify(dir, signal)
  await directory(dirname(output), true)
  signal.throwIfAborted()
  await mkdir(output, {mode: 0o700})
  const env: NodeJS.ProcessEnv = {...systemEnv, HOME: output, XDG_CACHE_HOME: join(output, ".cache"), RUST_LOG: "brush_cli=info"}
  for (const key of Object.keys(process.env))
    if (/^(VK_|WGPU_|CUDA_VISIBLE_DEVICES$|NVIDIA_VISIBLE_DEVICES$|XDG_RUNTIME_DIR$|LD_LIBRARY_PATH$)/.test(key))
      env[key] = process.env[key]
  const nvidia = "/usr/share/vulkan/icd.d/nvidia_icd.json"
  if (!Object.keys(env).some(k => /^(VK_|WGPU_)/.test(k)) && existsSync(nvidia) && existsSync("/dev/nvidiactl"))
    env.VK_DRIVER_FILES = nvidia
  progress(0.05, "启动 Brush 训练")
  let last = 0
  await run(join(dir, "brush_app"), [dataset, "--total-steps", String(steps), "--max-resolution", String(maxWidth),
    "--max-splats", String(maxGaussians), "--export-every", String(steps), "--export-path", output,
    "--export-name", "model.ply"], output, signal, env, text => {
    for (const match of text.matchAll(/Refine iter (\d+), (\d+) splats/g)) {
      const step = Number(match[1])
      if (step > last && step <= steps) {
        last = step
        progress(0.05 + 0.9 * step / steps, `Brush 第 ${step}/${steps} 步，${match[2]} 个高斯`)
      }
    }
  })
  signal.throwIfAborted()
  progress(0.97, "验证 Brush 高斯 PLY")
  const path = join(output, "model.ply")
  await directory(output)
  const count = await validateBrushPly(path, signal)
  signal.throwIfAborted()
  progress(1, `已验证 ${count} 个高斯`)
  return path
}
