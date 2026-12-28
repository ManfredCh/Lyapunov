import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { downloadSources, huggingFaceEndpoint, pythonIndex, pythonIndexes } from "../src/download-endpoints.ts"
import { installWheels } from "../src/reconstruction-runtime.ts"
import { sfmInstall, sfmSolve, sfmStatus } from "../src/sfm-provider.ts"

const options = { maxFrames: 5, maxWidth: 512, fps: 2, mode: "sequential" as const }
const hooks = () => ({ signal: new AbortController().signal, progress() {} })
const local = test.skipIf(process.platform !== "linux" || process.arch !== "x64" ||
  !Bun.which("ffmpeg") || !Bun.which("ffprobe"))

async function temporary(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "sfm provider "))
  try { await fn(root) } finally { await rm(root, { recursive: true, force: true }) }
}

test("相机解算拒绝相对脚本、非法参数和已有输出", () => temporary(async root => {
  await expect(sfmSolve(root, "bad.py", root, root, options, hooks())).rejects.toThrow("绝对路径")
  await expect(sfmSolve(root, "/bad.py", root, root, { ...options, fps: NaN }, hooks())).rejects.toThrow("采样频率")
  await expect(sfmSolve(root, "/bad.py", root, root, options, hooks())).rejects.toThrow("全新")
}))

test("未安装时仅查询，不创建目录或启动下载", () => temporary(async root => {
  const state = await sfmStatus(root)
  expect(state.installed).toBe(false)
  expect(state.reason).toBeTruthy()
  expect(await readdir(root)).toEqual([])
}))

local("安装不会替换同名未知目录", () => temporary(async root => {
  const dir = join(root, "sfm-4.2.1")
  await mkdir(dir)
  await writeFile(join(dir, "data"), "keep")
  await expect(sfmInstall(root, hooks())).rejects.toThrow("保留已有目录")
  expect(await readFile(join(dir, "data"), "utf8")).toBe("keep")
}))

local("创建环境前取消会清理本次暂存区", () => temporary(async root => {
  const controller = new AbortController()
  await expect(sfmInstall(root, { signal: controller.signal, progress(fraction) {
    if (fraction > 0) controller.abort(new Error("停止安装"))
  } })).rejects.toThrow("停止安装")
  expect(await readdir(root)).toEqual([])
}))

// Only emulate the child protocol, without installing any packages in CI.
async function stub(root: string, body: string) {
  const bin = join(root, "sfm-4.2.1", "bin")
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, "python"), '#!/bin/sh\nif [ "$3" = "-c" ]; then exit 0; fi\n' + body, { mode: 0o700 })
}

local("工作进程返回零也必须有真实摘要和有效计数", () => temporary(async root => {
  const out = join(root, "out")
  const event = JSON.stringify({ status: "completed", stage: "done", registeredImages: 0, points3D: 0,
    frames: 4, cameras: 1, cameraModel: "PINHOLE", mode: "sequential" })
  await stub(root, `mkdir "$7"; echo '${event}' | tee "$7/summary.json"`)
  await expect(sfmSolve(root, "/stub.py", root, out, options, hooks())).rejects.toThrow("摘要无效")
}))

local("按真实进度取消命令及其子进程", () => temporary(async root => {
  const controller = new AbortController()
  await stub(root, `(sleep 0.5; echo leaked > "$7") &
echo '{"status":"running","stage":"matching"}'
wait`)
  await expect(sfmSolve(root, "/stub.py", root, join(root, "leak"), options, {
    signal: controller.signal, progress() { controller.abort(new Error("停止解算")) },
  })).rejects.toThrow("停止解算")
  await Bun.sleep(650)
  expect(await readdir(root)).not.toContain("leak")
}))

test("区域首选、同地区备选与设置展示使用同一份端点表", () => {
  const domestic = [
    "https://pypi.tuna.tsinghua.edu.cn/simple",
    "https://mirrors.ustc.edu.cn/pypi/simple",
    "https://mirrors.aliyun.com/pypi/simple",
  ]
  expect(pythonIndexes("zh_CN")).toEqual(domestic)
  expect(pythonIndexes("en_US")).toEqual(["https://pypi.org/simple"])
  for (const region of ["zh_CN", "en_US"] as const) {
    const links = downloadSources(region)
    expect(links.filter(r => r.name.startsWith("PyPI")).map(r => r.url)).toEqual([...pythonIndexes(region)])
    for (const name of ["pycolmap", "bpy", "sand3d"])
      expect(links.find(r => r.name === name)?.url).toBe(pythonIndex(region) + "/" + name + "/")
    const hub = region === "zh_CN" ? "https://hf-mirror.com" : "https://huggingface.co"
    expect(huggingFaceEndpoint(region)).toBe(hub)
    expect(links.find(r => r.name === "Hugging Face")?.url).toBe(hub)
  }
})

test("无效地区不触发任何下载或安装", () => temporary(async root => {
  expect(() => huggingFaceEndpoint("invalid" as never)).toThrow("下载地区")
  await expect(sfmInstall(root, hooks(), "invalid" as never)).rejects.toThrow("下载地区")
  expect(await readdir(root)).toEqual([])
}))

// 在临时目录模拟 uv 协议，记录安装器实参。只对本组用例临时覆写 PATH。
local("三个同区索引依次尝试，国际源独立，始终保持哈希与解释器版本约束", () => temporary(async root => {
  const before = process.env.PATH
  const log = join(root, "calls")
  await writeFile(join(root, "uv"), [
    "#!/usr/bin/env python3", "import json, os, pathlib, sys",
    "root = pathlib.Path(__file__).parent",
    "with (root/'calls').open('a') as f: print(json.dumps([os.environ.get('HF_ENDPOINT'), *sys.argv[1:]]), file=f)",
    "if '--index-url' in sys.argv:",
    "    index = sys.argv[sys.argv.index('--index-url')+1]",
    "    if (root/'bad').exists(): sys.exit('SHA256 hash mismatch: failed to fetch')",
    "    if '.edu.cn' in index: sys.exit('failed to fetch: HTTP 503')",
  ].join("\n"), { mode: 0o700 })
  try {
    process.env.PATH = root + ":" + before
    const runFor = async (region: "zh_CN" | "en_US", version: "3.12" | "3.13") => {
      const stage = await mkdtemp(join(root, "wheels-"))
      await writeFile(log, "")
      return installWheels(stage, join(stage, "env"), "fake==1", "fixture", hooks(), region, version)
    }
    const calls = async (): Promise<string[][]> => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line))
    const indexes = async () => (await calls()).filter(args => args.includes("--index-url")).map(args => {
      expect(args).toContain("--require-hashes")
      expect(args).toContain("--only-binary")
      expect(args).toContain("--no-deps")
      return args[args.indexOf("--index-url") + 1]
    })
    await runFor("zh_CN", "3.13")
    expect((await calls()).every(args => args[0] === "https://hf-mirror.com")).toBe(true)
    expect(await indexes()).toEqual([...pythonIndexes("zh_CN")])
    expect((await calls()).find(row => row.includes("venv"))).toContain("3.13")
    await runFor("en_US", "3.12")
    expect((await calls()).every(args => args[0] === "https://huggingface.co")).toBe(true)
    expect(await indexes()).toEqual([...pythonIndexes("en_US")])
    expect((await calls()).find(row => row.includes("venv"))).toContain("3.12")
    await writeFile(join(root, "bad"), "")
    await expect(runFor("zh_CN", "3.12")).rejects.toThrow("hash mismatch")
    expect(await indexes()).toEqual([pythonIndex("zh_CN")])
  } finally {
    if (before === undefined) delete process.env.PATH
    else process.env.PATH = before
  }
}))
