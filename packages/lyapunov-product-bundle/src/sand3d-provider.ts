/** sand3d 是可选的本地建模环境。探测从不安装，升级按版本并存。 */
import { lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"
import { HF_MIRROR, pythonIndexes, type DownloadRegion } from "./download-endpoints.ts"
import { exists, installWheels, interpreter, message, run, type ReconstructionHooks } from "./reconstruction-runtime.ts"

// 上游 1.8.0 的 env/kit.lock、sand3d 发行包以及 PyPI 对应版本的轮子摘要。
// bpy 5.2.6 在导出回归上有差别，不能仅限制为 5.2.x。
const wheels = `attrs==26.1.0 --hash=sha256:c647aa4a12dfbad9333ca4e71fe62ddc36f4e63b2d260a37a8b83d2f043ac309
bpy==5.2.2 --hash=sha256:e447dba63ea14ac6a3f10ea23fa7828c6af2a3d5b2ba206ad2262a54d5aa7cf7 --hash=sha256:3dfd1a9e7a5aec0f0fe95a1b01d10cd66e212b16ea38b77d132159dc9a666d45
cattrs==26.2.1 --hash=sha256:a12aaa3453dc8f633a815293179f08b7421ed18d2575c459c3c736f840beac24
certifi==2026.7.22 --hash=sha256:62f22742b58a1a33014a2b6b706588a8d7e2a88ae7bd1a6ebe8c992928483775
charset-normalizer==3.5.2 --hash=sha256:7218e8f32b0956cfcd048fd42d9d5779809745ca1d86113ca56f66e7ae1549c4 --hash=sha256:b6b751274acb69d77b3323d6b7dbaa3c7fdfc1eb829b7eb61d262f32e1af9685 --hash=sha256:6045373d5a89a5ec71afde535db987ca28e76dfa276c2d4c818265b375d4b055
cython==3.3.0 --hash=sha256:03056533fe4fdbc4f1d34a39178f9a4937ff35196f8bcdde2a67b5b5809c61fe --hash=sha256:23942b0662642927a55676e4b26e6840fb166dd7d76436384685227e7e8619a4 --hash=sha256:9b24b5c8cd536946b62086fcafee6d5509d3f549f72d553d2336af87ffbe0da1
idna==3.20 --hash=sha256:ab7ae7122974553370f0bdb919e1a960b2cd1bc1ef0276416d896db81c14582c
numpy==2.5.3 --hash=sha256:92f30e89b8ee0ecf363033576c422b2f58fed6a80bed0aa48dff6d14c654663e --hash=sha256:f9a2353b37a1a9e78fd82b27ad7e2a32a2d036604d18f02b05e3136c62ca3b09 --hash=sha256:a5fa86b80fd24bcd1aff83ad23be44ea323de3f787be8f8b15d4a65621e25321
requests==2.34.2 --hash=sha256:2a0d60c172f83ac6ab31e4554906c0f3b3588d37b5cb939b1c061f4907e278e0
typing-extensions==4.16.0 --hash=sha256:481caa481374e813c1b176ada14e97f1f67a4539ce9cfeb3f350d78d6370c2e8
urllib3==2.8.0 --hash=sha256:0cf3cae568d36aa9576b28dfb35f11328f1cb974ca7647d9475ebb86c75ac6e3
zstandard==0.25.0 --hash=sha256:a1a4ae2dec3993a32247995bdfe367fc3266da832d82f8438c8570f989753de1 --hash=sha256:8e735494da3db08694d26480f1493ad2cf86e99bdd53e8e9771b2752a5c0246a
sand3d==1.8.0 --hash=sha256:14de1ff3420e1ab48d6406a8db70fa3b4560f8eda6529b4e3a9d687135f74ce8
`
const version = "sand3d-1.8.0-bpy-5.2.2-py313"
const installedDir = (root: string) => join(root, version)
export const sandInterpreter = (root: string) => interpreter(installedDir(root))

function supported() {
  if (!((process.platform === "linux" && process.arch === "x64") ||
        (process.platform === "darwin" && process.arch === "arm64")))
    throw Error("sand3d 支持 Linux x64 或 Apple Silicon，需要本机 Python 3.13")
}

async function safeDir(path: string) {
  if (!isAbsolute(path) || resolve(path) !== path || path === "/") throw Error("sand3d 需要规范的本地绝对路径")
  const st = await lstat(path)
  if (!st.isDirectory() || await realpath(path) !== path || st.uid !== process.getuid!() || st.mode & 0o002)
    throw Error("sand3d 安装路径不受信任")
}

const probe = String.raw`
import hashlib,sys
from pathlib import Path
from importlib.metadata import version
root = Path(sys.argv[1])
if sys.version_info[:2] != (3, 13) or sys.prefix == sys.base_prefix or Path(sys.prefix) != root:
    raise RuntimeError("需要独立的 Python 3.13")
for line in (root / "requirements.lock").read_text().splitlines():
    name, expected = line.split()[0].split("==")
    if version(name) != expected:
        raise RuntimeError("依赖版本错误 " + name)
pkg = root / "lib/python3.13/site-packages/sand3d"
digest = hashlib.sha256()
for path in sorted(pkg.rglob("*.py")):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 4 * 1024 * 1024:
        raise RuntimeError("sand3d 文件异常")
    digest.update(path.relative_to(pkg).as_posix().encode() + b"\0" + path.read_bytes() + b"\0")
if digest.hexdigest() != "f48355196f43668b8b178a056e79aef7a972c25bcb7a640d15fbb2da47a9f02c":
    raise RuntimeError("sand3d 源码完整性校验失败")
import bpy, sand3d
if bpy.app.version != (5, 2, 2) or not callable(sand3d.export):
    raise RuntimeError("Blender 或 sand3d 导出器不可用")
`

async function verify(dir: string, signal: AbortSignal) {
  signal.throwIfAborted()
  await safeDir(dir)
  await safeDir(join(dir, "bin"))
  const lock = join(dir, "requirements.lock")
  const st = await lstat(lock)
  if (!st.isFile() || st.size !== Buffer.byteLength(wheels) || (await readFile(lock, "utf8")) !== wheels ||
      !(await lstat(join(dir, "pyvenv.cfg"))).isFile())
    throw Error("sand3d 的依赖清单或环境文件不完整")
  await run(interpreter(dir), ["-I", "-B", "-c", probe, dir], signal, undefined, {
    cwd: dir,
    env: {
      HOME: dir, PATH: "/usr/bin:/bin", LANG: "C.UTF-8",
      HF_ENDPOINT: HF_MIRROR, HF_HUB_OFFLINE: "1", CUDA_VISIBLE_DEVICES: "",
      OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "2",
    },
  })
}

export async function sandStatus(root: string): Promise<{ installed: boolean; reason?: string }> {
  try {
    supported()
    await safeDir(root)
    await verify(installedDir(root), AbortSignal.timeout(30000))
    return { installed: true }
  } catch (error) {
    return { installed: false, reason: (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "sand3d 未安装或缺少组件，需要 Python 3.13" : message(error) }
  }
}

export async function sandInstall(root: string, hooks: ReconstructionHooks, region: DownloadRegion) {
  const { signal, progress } = hooks
  signal.throwIfAborted()
  supported()
  pythonIndexes(region)
  await safeDir(root)
  const dest = installedDir(root)
  if (await exists(dest)) {
    try { await verify(dest, signal) }
    catch (error) {
      signal.throwIfAborted()
      throw Error("已保留现有 sand3d 目录，请检查安装是否完整。" + message(error))
    }
    progress(1, "已验证本机 sand3d 1.8.0 与 Blender 5.2.2")
    return
  }

  const stage = await mkdtemp(join(root, ".sand3d-"))
  const target = join(stage, "env")
  try {
    await installWheels(stage, target, wheels, "sand3d 1.8.0、Blender 5.2.2 及依赖", hooks, region, "3.13")
    signal.throwIfAborted()
    progress(.90, "检查 Python、Blender 及建模接口")
    await writeFile(join(target, "requirements.lock"), wheels, { signal, flag: "wx", mode: 0o600 })
    await verify(target, signal)
    await safeDir(root)
    if (await exists(dest)) throw Error("已有同名 sand3d 环境，保留原件")
    signal.throwIfAborted()
    await rename(target, dest)
    progress(1, "已安装并校验 sand3d 1.8.0 与 Blender 5.2.2")
  } catch (error) {
    signal.throwIfAborted()
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && (error as NodeJS.ErrnoException).path === "python3.13")
      throw Error("未找到 Python 3.13，请安装后重试。")
    throw error
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
