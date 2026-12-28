import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [cliArgument, packageArgument, pythonArgument, outputArgument, armArgument] = process.argv.slice(2).filter(argument => argument !== '--graph')
if (!outputArgument) throw new Error('用法：node smoke.mjs [--graph] <DSH bin.js> <插件归档或目录> <MuJoCo Python> <输出目录> [arm.xml]')
const cli = resolve(cliArgument)
const output = resolve(outputArgument)
await mkdir(output, { recursive: true })
const trial = await mkdtemp(join(output, 'smoke-'))
const workspace = join(trial, 'workspace')
await mkdir(workspace)
const armFixture = armArgument ? join(workspace, 'arm.xml') : undefined
if (armFixture) await copyFile(resolve(armArgument), armFixture)
if (process.env.LYAPUNOV_OFFLINE_USD_FIXTURE) {
  await copyFile(resolve(process.env.LYAPUNOV_OFFLINE_USD_FIXTURE), join(workspace, 'workflow-fixture.glb'))
}
const dshHome = join(trial, 'dsh')
const profile = 'lyapunov-plugin-acceptance'
const env = {
  PATH: process.env.PATH,
  LANG: 'C.UTF-8',
  DSH_HOME: dshHome,
  DSH_TELEMETRY_DISABLED: '1',
  MUJOCO_GL: process.env.MUJOCO_GL || 'osmesa',
  PYOPENGL_PLATFORM: process.env.PYOPENGL_PLATFORM || 'osmesa',
  LYAPUNOV_MUJOCO_PYTHON: resolve(pythonArgument),
  HF_ENDPOINT: 'https://hf-mirror.com',
  ...(process.env.LYAPUNOV_OFFLINE_USD_PYTHON ? { LYAPUNOV_OFFLINE_USD_PYTHON: process.env.LYAPUNOV_OFFLINE_USD_PYTHON, LYAPUNOV_USD_PYTHON: process.env.LYAPUNOV_OFFLINE_USD_PYTHON } : {}),
}
function run(name, args) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: workspace, env, encoding: 'utf8', timeout: 120000 })
  const log = join(trial, name + '.log')
  writeFileSync(log, (result.stdout ?? '') + (result.stderr ?? ''))
  if (result.status !== 0) throw new Error(name + ' 失败，见 ' + log + '，退出 ' + (result.status ?? result.error))
  return result.stdout
}
const hostVersion = run('dsh-version', ['--version']).trim()
assert.equal(hostVersion, JSON.parse(await readFile(new URL('../../UPSTREAM_LOCK.json', import.meta.url), 'utf8')).version)
run('profile-create', ['--profile', profile, '--from-default-profile', 'web', '--dump-default-config'])
run('plugin-add', ['plugin', '--profile', profile, 'add', resolve(packageArgument)])
const manifest = JSON.parse(await readFile(join(dshHome, 'profiles', profile, 'package.json'), 'utf8'))
assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@lyapunov/dsh-plugin'])
const composed = run('profile-config', ['--profile', profile, '--dump-config'])
for (const name of ['scene', 'simulation', 'robot-tools', 'recording', 'policy', 'agent-graph', 'task-check', 'campaign-projection', 'skills', 'workspace']) {
  assert(composed.includes('@lyapunov/dsh-plugin/' + name), 'missing @lyapunov/dsh-plugin/' + name)
}
const receiptPath = join(trial, 'receipt.json')
const hostFile = process.argv.includes('--graph') ? 'graph-smoke-host.mjs' : 'smoke-host.mjs'
const copiedHost = join(trial, hostFile)
await copyFile(join(import.meta.dirname, hostFile), copiedHost)
const overlay = join(trial, 'smoke.patch.yml')
await writeFile(overlay, JSON.stringify([{ insert: [{
  id: 'lyapunov-plugin-acceptance',
  name: copiedHost,
  config: { workspace, receipt: receiptPath, armFixture, testOfflineUsd: Boolean(process.env.LYAPUNOV_OFFLINE_USD_FIXTURE), testCrowd: process.env.LYAPUNOV_TEST_PACKAGED_CROWD === '1' },
}]}]))
const child = spawn(process.execPath, [cli, '--profile', profile, '--patch', overlay, '--no-open', '--port', '0'], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] })
const exit = once(child, 'exit')
let hostLog = ''
child.stdout.setEncoding('utf8').on('data', value => { hostLog += value })
child.stderr.setEncoding('utf8').on('data', value => { hostLog += value })
try {
  const deadline = Date.now() + 90000
  while (Date.now() < deadline) {
    const content = await readFile(receiptPath, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (content) {
      const receipt = JSON.parse(content)
      if (receipt.status !== 'PASS') throw new Error(receipt.error)
      console.log(JSON.stringify(receipt, null, 2))
      break
    }
    if (child.exitCode !== null) throw new Error('DSH Host 提前退出 ' + child.exitCode + '\n' + hostLog)
    await delay(250)
  }
  assert.equal(JSON.parse(await readFile(receiptPath, 'utf8')).status, 'PASS')
} finally {
  if (child.exitCode === null) child.kill('SIGTERM')
  const timedOut = Symbol()
  let outcome = await Promise.race([exit, delay(8000, timedOut, { ref: false })])
  if (outcome === timedOut) {
    child.kill('SIGKILL')
    outcome = await exit
  }
  await writeFile(join(trial, 'web-host.log'), hostLog.replace(/https?:\/\/[^\s"']+\?token=[^\s"']+/g, '[本地认证地址]'))
  await writeFile(join(trial, 'host-exit.json'), JSON.stringify(outcome) + '\n')
  console.log('验收目录：' + trial)
}
