import { expect, test } from "bun:test"
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { sandInstall, sandInterpreter, sandStatus } from "../src/sand3d-provider.ts"

const supported = test.skipIf(!((process.platform === "linux" && process.arch === "x64") ||
  (process.platform === "darwin" && process.arch === "arm64")))
const hooks = () => ({ signal: new AbortController().signal, progress() {} })
const temporary = async (fn: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "lya-sand3d-"))
  try { await fn(root) } finally { await rm(root, { recursive: true, force: true }) }
}

test("sand3d 状态探测不会创建模块目录，解释器只能从自己的版本目录解析", () => temporary(async root => {
  const missing = join(root, "modules")
  expect((await sandStatus(missing)).installed).toBe(false)
  expect((await sandStatus(root)).installed).toBe(false)
  expect(await readdir(root)).toEqual([])
  expect(sandInterpreter(root)).toBe(join(root, "sand3d-1.8.0-bpy-5.2.2-py313/bin/python"))
}))

supported("拒绝异常路径、错误地区及危险链接，不触碰其他模块", () => temporary(async root => {
  const shared = join(root, "other")
  await mkdir(shared)
  await symlink(shared, join(root, "alias"))
  await expect(sandInstall(join(root, "alias"), hooks(), "zh_CN")).rejects.toThrow("不受信任")
  await expect(sandInstall("modules", hooks(), "zh_CN")).rejects.toThrow("绝对路径")
  await expect(sandInstall(root, hooks(), "remote" as "zh_CN")).rejects.toThrow("下载地区")
  const dest = dirname(dirname(sandInterpreter(root)))
  await symlink(shared, dest)
  expect((await sandStatus(root)).installed).toBe(false)
  await expect(sandInstall(root, hooks(), "en_US")).rejects.toThrow("保留")
  expect((await lstat(dest)).isSymbolicLink()).toBe(true)
  expect(await readdir(shared)).toEqual([])
}))

supported("环境标记损坏时不运行未知解释器，不覆盖已有目录", () => temporary(async root => {
  const python = sandInterpreter(root)
  const env = dirname(dirname(python))
  await mkdir(dirname(python), { recursive: true })
  await writeFile(join(env, "requirements.lock"), "damaged")
  await writeFile(python, "#!" + process.execPath + "\nrequire('node:fs').writeFileSync(" +
    JSON.stringify(join(root, "unexpected")) + ", 'ran')\n", { mode: 0o700 })
  expect((await sandStatus(root)).installed).toBe(false)
  await expect(sandInstall(root, hooks(), "en_US")).rejects.toThrow("保留")
  expect(await readFile(join(env, "requirements.lock"), "utf8")).toBe("damaged")
  expect(await readdir(root)).toEqual([env.slice(root.length + 1)])
}))

supported("取消安装会清理本次暂存目录，保留原来的用户文件", () => temporary(async root => {
  const ac = new AbortController()
  await writeFile(join(root, "persistent"), "contents")
  const job = { signal: ac.signal, progress: () => ac.abort(new Error("人工取消")) }
  await expect(sandInstall(root, job, "en_US")).rejects.toThrow("人工取消")
  await expect(sandInstall(root, job, "zh_CN")).rejects.toThrow("人工取消")
  expect(await readdir(root)).toEqual(["persistent"])
}))

supported("两个地区均锁定 Python 3.13 和依赖摘要，哈希失败不得更换来源", () => temporary(async root => {
  // 本测试只使用本地替身，不访问任何软件源。安装失败也要验证实际传入的校验参数。
  const path = process.env.PATH
  const fake = join(root, "uv")
  const log = join(root, "calls.jsonl")
  await writeFile(fake, "#!" + process.execPath + "\n" + [
    "const fs=require('node:fs'),args=process.argv.slice(2)",
    "const file=args.indexOf('-r')",
    "const lock=file===-1?'':fs.readFileSync(args[file+1],'utf8')",
    "fs.appendFileSync(" + JSON.stringify(log) + ", JSON.stringify({args,lock})+'\\n')",
    "if (file!==-1) { console.error('checksum mismatch'); process.exit(2) }",
  ].join("\n"), { mode: 0o700 })
  try {
    process.env.PATH = root
    for (const region of ["zh_CN", "en_US"] as const) {
      await expect(sandInstall(root, hooks(), region)).rejects.toThrow("checksum mismatch")
    }
  } finally {
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
  }
  const calls = (await readFile(log, "utf8")).trim().split("\n").map(line =>
    JSON.parse(line) as { args: string[]; lock: string })
  const venv = calls.filter(c => c.args.includes("venv"))
  expect(venv).toHaveLength(2)
  for (const v of venv) {
    expect(v.args[v.args.indexOf("--python") + 1]).toBe("3.13")
    expect(v.args).toContain("--no-python-downloads")
  }
  const installs = calls.filter(c => c.args.includes("install"))
  expect(installs.map(c => c.args[c.args.indexOf("--index-url") + 1])).toEqual([
    "https://pypi.tuna.tsinghua.edu.cn/simple", "https://pypi.org/simple",
  ])
  for (const { args, lock } of installs) {
    expect(args).toContain("--require-hashes")
    expect(args).toContain("--only-binary")
    expect(args).toContain("--no-deps")
    expect(lock).toContain("sand3d==1.8.0 ")
    expect(lock).toContain("bpy==5.2.2 ")
    const lines = lock.trim().split("\n")
    expect(lines.length).toBe(13)
    for (const line of lines) expect(line).toMatch(/^[\w-]+==[\d.]+( --hash=sha256:[a-f0-9]{64})+$/)
  }
  expect((await readdir(root)).sort()).toEqual(["calls.jsonl", "uv"])
}))
