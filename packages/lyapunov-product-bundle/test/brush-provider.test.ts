import {expect, test} from "bun:test"
import {copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {brushArchiveUrl, downloadSources} from "../src/download-endpoints.ts"
import {brushInstall, brushStatus, brushTrain, validateBrushPly} from "../src/brush-provider.ts"

const asset = "brush-app-x86_64-unknown-linux-gnu.tar.xz"
const version = "brush-v0.3.0"
const hooks = {signal: new AbortController().signal, progress() {}}
const opts = {steps: 500, maxWidth: 480, maxGaussians: 60000}
const linux = process.platform === "linux" && process.arch === "x64"
async function isolated(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "brush-test-"))
  try { await fn(root) } finally { await rm(root, {recursive: true, force: true}) }
}

test.if(linux)("检查不写入，取消和非法参数不启动安装或训练", () => isolated(async root => {
  expect((await brushStatus(root)).installed).toBe(false)
  const stop = {...hooks, signal: AbortSignal.abort(new Error("停止"))}
  await expect(brushInstall(root, stop)).rejects.toThrow("停止")
  await expect(brushTrain(root, root, join(root, "out"), opts, stop)).rejects.toThrow("停止")
  await expect(brushTrain(root, root, join(root, "out"), {...opts, steps: 0}, hooks)).rejects.toThrow("正整数")
  expect(await readdir(root)).toEqual([])
}))

test.if(linux)("拒绝链接、损坏缓存和未知安装目录，保留未知文件", () => isolated(async root => {
  const cache = join(root, asset)
  const target = join(root, version)
  const sentinel = join(root, "existing")
  await writeFile(sentinel, "保留")
  await symlink(sentinel, cache)
  await expect(brushInstall(root, hooks)).rejects.toThrow("链接")
  await rm(cache)
  await writeFile(cache, Buffer.alloc(44242224))
  await expect(brushInstall(root, hooks)).rejects.toThrow("SHA-256")
  await symlink(root, target)
  await expect(brushInstall(root, hooks)).rejects.toThrow("链接")
  await rm(target)
  await mkdir(target)
  await writeFile(join(target, "important"), "保留")
  await expect(brushInstall(root, hooks)).rejects.toThrow()
  expect(await readFile(join(target, "important"), "utf8")).toBe("保留")
  expect(await readFile(sentinel, "utf8")).toBe("保留")
  expect((await readdir(root)).some(name => name.startsWith(".brush-"))).toBe(false)
}))

test.if(linux)("高斯 PLY 校验覆盖属性、长度、非有限值、空文件和链接", () => isolated(async root => {
  const path = join(root, "model.ply")
  const props = "x y z opacity f_dc_0 f_dc_1 f_dc_2 scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3".split(" ")
  const header = "ply\nformat binary_little_endian 1.0\nelement vertex 1\n" +
    props.map(p => "property float " + p + "\n").join("") + "end_header\n"
  const body = Buffer.alloc(props.length * 4)
  await writeFile(path, Buffer.concat([Buffer.from(header), body]))
  expect(await validateBrushPly(path, hooks.signal)).toBe(1)
  const link = join(root, "link")
  await symlink(path, link)
  await expect(validateBrushPly(link, hooks.signal)).rejects.toThrow("链接")
  for (const invalid of ["", header, header.replace("rot_3", "other") + body.toString()]) {
    await writeFile(path, invalid)
    await expect(validateBrushPly(path, hooks.signal)).rejects.toThrow("无效")
  }
  body.writeFloatLE(NaN)
  await writeFile(path, Buffer.concat([Buffer.from(header), body]))
  await expect(validateBrushPly(path, hooks.signal)).rejects.toThrow("非有限")
}))

// 仅在明确提供官方压缩包时验收真实安装，不访问网络、不运行训练。
const offline = process.env.BRUSH_TEST_ARCHIVE
test.if(linux && !!offline)("离线安装、取消、并发目标冲突和二进制损坏", () => isolated(async root => {
  const cache = join(root, asset)
  const target = join(root, version)
  await copyFile(offline!, cache)
  const abort = new AbortController()
  await expect(brushInstall(root, {signal: abort.signal, progress() { abort.abort(new Error("停止")) }})).rejects.toThrow("停止")
  expect(await readdir(root)).toEqual([asset])
  const {mkdirSync} = await import("node:fs")
  await expect(brushInstall(root, {...hooks, progress(n) { if (n === 0.82) mkdirSync(target) }})).rejects.toThrow("未覆盖")
  expect(await readdir(target)).toEqual([])
  await rm(target, {recursive: true})
  await brushInstall(root, hooks)
  const status = await brushStatus(root)
  expect(status.installed).toBe(true)
  expect((await readdir(target)).sort()).toEqual(["LICENSE", "brush_app"])
  await brushInstall(root, hooks)
  const data = join(root, "input")
  const out = join(root, "output")
  await mkdir(data)
  await mkdir(out)
  await writeFile(join(out, "model.ply"), "保留")
  await expect(brushTrain(root, data, out, opts, hooks)).rejects.toThrow("EEXIST")
  expect(await readFile(join(out, "model.ply"), "utf8")).toBe("保留")
  await writeFile(status.binary, "broken")
  expect((await brushStatus(root)).installed).toBe(false)
  await expect(brushInstall(root, hooks)).rejects.toThrow("长度")
}), 30000)

test("两区均指向同一已固定版本的官方发布，拒绝未知地区", () => isolated(async root => {
  const official = "https://github.com/ArthurBrussee/brush/releases/download/v0.3.0/" + asset
  for (const region of ["zh_CN", "en_US"] as const) {
    expect(brushArchiveUrl(region)).toBe(official)
    expect(downloadSources(region).find(x => x.name === "Brush 0.3.0")?.url).toBe(official)
  }
  if (linux) await expect(brushInstall(root, hooks, "unknown" as never)).rejects.toThrow("下载地区")
  expect(await readdir(root)).toEqual([])
}))
