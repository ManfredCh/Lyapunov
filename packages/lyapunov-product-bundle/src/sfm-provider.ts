/** Optional, isolated CPU reconstruction. Status and solve never invoke a package manager. */
import { pythonIndex, type DownloadRegion } from "./download-endpoints.ts"
import { exists, interpreter, message, run, installWheels, type ReconstructionHooks as Hooks } from "./reconstruction-runtime.ts"
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises"
import { isAbsolute, join, resolve } from "node:path"

type Options = { maxFrames: number; maxWidth: number; fps: number; mode: "sequential" | "incremental" | "unordered" }
type Counts = { registeredImages: number; points3D: number; frames: number; solver: "glomap" | "incremental"; preview?: unknown }

const wheels = `pycolmap==4.2.1 --hash=sha256:711cef7bd0d30326a5d75967043371c98667f24db305b8cd5cd19339d02a7073
numpy==2.2.6 --hash=sha256:fd83c01228a688733f1ded5201c678f0c53ecc1006ffbc404db9f7a899ac6249
pillow==11.3.0 --hash=sha256:676b2815362456b5b3216b4fd5bd89d362100dc6f4945154ff172e206a22c024
`
const environment = (root: string) => resolve(root, "sfm-4.2.1")
async function prerequisites(signal: AbortSignal) {
  if (process.platform !== "linux" || process.arch !== "x64")
    throw new Error("相机解算目前仅支持 Linux x64，需 glibc 2.28 或更新版本")
  for (const tool of ["ffmpeg", "ffprobe"]) {
    await run(tool, ["-version"], signal)
  }
}

const probe = `
import sys, pycolmap, numpy, PIL
from PIL import Image
if sys.prefix == sys.base_prefix or sys.version_info[:2] != (3, 12):
    raise RuntimeError("需要独立 Python 3.12 环境")
if (pycolmap.__version__, numpy.__version__, PIL.__version__) != ("4.2.1", "2.2.6", "11.3.0"):
    raise RuntimeError("相机解算依赖版本与安装清单不一致")
`
async function check(dir: string, signal: AbortSignal) {
  if (!await exists(interpreter(dir))) throw new Error("尚未安装 CPU 相机解算环境")
  await run(interpreter(dir), ["-I", "-B", "-c", probe], signal)
}

export async function sfmStatus(root: string): Promise<{ installed: boolean; python: string; reason?: string }> {
  const dir = environment(root)
  const python = interpreter(dir)
  try {
    const signal = AbortSignal.timeout(15000)
    await prerequisites(signal)
    await check(dir, signal)
    return { installed: true, python }
  } catch (e) {
    return { installed: false, python, reason: message(e) }
  }
}

export async function sfmInstall(root: string, { signal, progress }: Hooks, region: DownloadRegion = "en_US"): Promise<void> {
  const dir = environment(root)
  signal.throwIfAborted()
  pythonIndex(region)
  progress(0, "检查 FFmpeg 和平台")
  await prerequisites(signal)
  if (await exists(dir)) {
    try { await check(dir, signal) }
    catch (e) {
      signal.throwIfAborted()
      throw new Error(`保留已有目录 ${dir}，请检查后移走该目录再安装。\n${message(e)}`)
    }
    progress(1, "已验证现有相机解算环境")
    return
  }
  await mkdir(root, { recursive: true })
  const staging = await mkdtemp(join(root, ".sfm-install-"))
  try {
    const target = join(staging, "env")
    await installWheels(staging, target, wheels, "pycolmap、NumPy 和 Pillow", {signal, progress}, region)
    progress(0.9, "验证 CPU 解算依赖")
    await check(target, signal)
    if (await exists(dir)) throw new Error(`安装目录已被占用，未替换 ${dir}`)
    signal.throwIfAborted()
    await rename(target, dir)
    progress(1, "相机解算环境已安装")
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

// Re-open the published files instead of treating a successful child exit as evidence.
const verify = `
from pathlib import Path
import json, re, sys, pycolmap
from PIL import Image
base = Path(sys.argv[1])
summary = json.loads((base/"summary.json").read_text(encoding="utf8"))
sparse = base/"sparse"/"0"
for name in ("cameras.bin", "images.bin", "points3D.bin"):
    if (sparse/name).stat().st_size <= 8:
        raise ValueError("缺少有效的 COLMAP 文件 " + name)
model = pycolmap.Reconstruction(str(sparse))
if (model.num_reg_images(), model.num_points3D(), model.num_cameras()) != (
    summary["registeredImages"], summary["points3D"], summary["cameras"]):
    raise ValueError("稀疏模型与解算摘要不一致")
for i in model.reg_image_ids():
    image = model.images[i]
    camera = model.cameras[image.camera_id]
    if camera.model != pycolmap.CameraModelId.PINHOLE or not re.fullmatch("[0-9]+[.]png", image.name):
        raise ValueError("非 PINHOLE 模型或异常图像引用")
    with Image.open(base/"images"/image.name) as frame:
        if frame.size != (camera.width, camera.height):
            raise ValueError("图像与内参尺寸不一致")
        frame.verify()
`

const stages: Record<string, [number, string]> = {
  prepare: [0.02, "检查输入"], sampling: [0.05, "整理影像"], features: [0.2, "提取特征"],
  matching: [0.4, "匹配特征"], mapping: [0.6, "解算相机"], undistortion: [0.85, "校正镜头畸变"],
}

export async function sfmSolve(root: string, script: string, input: string, output: string,
  options: Options, { signal, progress }: Hooks): Promise<Counts> {
  signal.throwIfAborted()
  const { maxFrames, maxWidth, fps, mode } = options
  if (!isAbsolute(script)) throw new Error("解算脚本必须使用绝对路径")
  if (!Number.isSafeInteger(maxFrames) || maxFrames < 3 || !Number.isSafeInteger(maxWidth) ||
      maxWidth < 1 || !Number.isFinite(fps) || fps <= 0 || !["sequential", "incremental", "unordered"].includes(mode))
    throw new Error("请检查相机解算帧数、宽度、采样频率和匹配模式")
  if (await exists(output)) throw new Error("需要全新的解算输出目录")
  const dir = environment(root)
  await prerequisites(signal)
  await check(dir, signal)
  let receipt: Counts | undefined
  let diagnostic = ""
  try {
    await run(interpreter(dir), ["-I", "-B", script, "--input", resolve(input), "--output", resolve(output),
      "--max-frames", String(maxFrames), "--max-width", String(maxWidth), "--fps", String(fps), "--mode", mode],
    signal, (line) => {
      const event = JSON.parse(line)
      if (event.status === "failed") diagnostic = String(event.error || "相机解算失败")
      if (event.status === "completed" && event.stage === "done") receipt = event
      if (event.status !== "running" || !Object.hasOwn(stages, event.stage)) return
      const [fraction, detail] = stages[event.stage]
      if (event.stage === "sampling" && event.total > 0) {
        progress(fraction + 0.14 * event.frames / event.total, `${detail} ${event.frames}/${event.total}`)
      } else if (event.stage === "mapping" && event.solver === "glomap") {
        progress(fraction, "GLOMAP · 正在联合解算长序列相机")
      } else if (event.stage === "mapping" && event.globalFallback) {
        progress(fraction, "全局解算无有效模型，改用增量配准")
      } else if (event.stage === "mapping" && Number.isSafeInteger(event.registrations) && event.registrations > 0 && event.frames > 0) {
        progress(fraction + 0.24 * Math.min(1, event.registrations / event.frames),
          `${detail} · 配准进度 ${event.registrations}/${event.frames}，最终视角数以回读为准`)
      } else progress(fraction, detail)
    })
  } catch (e) {
    signal.throwIfAborted()
    throw diagnostic ? new Error(diagnostic) : e
  }
  progress(0.95, "回读稀疏模型和去畸变影像")
  const summary = JSON.parse(await readFile(join(output, "summary.json"), "utf8"))
  const { registeredImages, points3D, frames } = summary
  if (diagnostic || !receipt || summary.status !== "completed" || summary.stage !== "done" ||
      summary.cameraModel !== "PINHOLE" || summary.mode !== mode ||
      !["glomap", "incremental"].includes(summary.solver) || summary.solver !== receipt.solver ||
      ![registeredImages, points3D, frames, summary.cameras].every(Number.isSafeInteger) ||
      registeredImages < 3 || points3D < 1 || summary.cameras < 1 || frames > maxFrames ||
      registeredImages > frames || registeredImages !== receipt.registeredImages ||
      points3D !== receipt.points3D || frames !== receipt.frames)
    throw new Error(diagnostic || "相机解算摘要无效或与进程回执不一致")
  await run(interpreter(dir), ["-I", "-B", "-c", verify, resolve(output)], signal)
  progress(1, `已注册 ${registeredImages}/${frames} 个视角，${points3D} 个三维点`)
  return { registeredImages, points3D, frames, solver:summary.solver, preview:summary.preview }
}
