import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const directory = import.meta.dirname
const root = resolve(directory, '../..')
const args = process.argv.slice(2)
const noPack = args.includes('--no-pack')
const outputArg = args.find(arg => !arg.startsWith('--'))
const output = resolve(outputArg ?? join(root, '.runtime/dsh-plugin'))
await mkdir(output, { recursive: true })
const stage = await mkdtemp(join(output, 'package-'))
const dist = join(stage, 'dist')
await mkdir(dist, { recursive: true })

const providerEntries = [
  'asset-bake', 'blender', 'depth-estimation',
  'grasp-analytic', 'grasp-anygrasp', 'grasp-graspgenx',
  'human-crowd', 'live-cua', 'motion-mink', 'motion-ompl',
  'segment-sam3', 'teleop-capture',
  'generate-image', 'generate-hunyuan', 'generate-marble', 'generate-tripo',
]

const paths: Record<string, string> = {
  scene: join(directory, 'scene.ts'),
  simulation: join(directory, 'simulation.ts'),
  'robot-tools': join(root, 'packages/robot-tools/src/plugin.ts'),
  recording: join(directory, 'recording.ts'),
  plugin: join(directory, 'workbench-host.ts'),
  'agent-graph': join(root, 'packages/agent-graph/src/plugin.ts'),
  'campaign-projection': join(directory, 'campaign-projection.ts'),
  policy: join(directory, 'policy.ts'),
  'task-check': join(directory, 'task-check.ts'),
  skills: join(directory, 'skills.ts'),
  share: join(root, 'packages/lyapunov-share/src/plugin.ts'),
  workspace: join(directory, 'workspace.ts'),
  ...Object.fromEntries(providerEntries.map(name => [name, join(root, 'packages', name, 'src/plugin.ts')])),
}

const packageOfEntry: Record<string, string> = {
  scene: 'scene-kit',
  simulation: 'sim-contract',
  recording: 'robot-workflows',
  plugin: 'lyapunov-shell',
  'campaign-projection': 'lyapunov-shell',
  policy: 'policy-registry',
  'task-check': 'sim-task-check',
  skills: 'agent-graph',
  share: 'lyapunov-share',
  workspace: 'lyapunov-workspace',
}

const workerConsumerDirectories = new Set<string>()
for (const [name, entry] of Object.entries(paths)) {
  const outputDirectory = join(stage, 'packages', packageOfEntry[name] ?? name, 'dist')
  const result = await Bun.build({
    entrypoints: [entry],
    outdir: outputDirectory,
    naming: name + '.js',
    target: 'node',
    format: 'esm',
    splitting: name === 'plugin' || name === 'simulation',
    external: ['@deepseek-ai/*'],
  })
  if (!result.success) throw new AggregateError(result.logs, name + ' 构建失败')
  for (const file of result.outputs) {
    if (file.path.endsWith('.js') && /bake\.py|geometry-worker\.js/.test(await file.text())) {
      workerConsumerDirectories.add(outputDirectory)
    }
  }
}

const client = await Bun.build({
  entrypoints: [join(directory, 'client.tsx')],
  target: 'browser',
  format: 'cjs',
  external: [
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-primitives/client',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-client-ui-slots/client',
    'react',
    'react-dom',
    'react-dom/client',
    'react/jsx-runtime',
  ],
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  plugins: [{ name: 'lyapunov-viewer', setup(builder) {
    builder.onResolve({ filter: /^@lyapunov\/viewer\/client$/ }, () => ({
      path: join(root, 'packages/viewer/src/client.tsx'),
    }))
  }}],
})
if (!client.success) throw new AggregateError(client.logs, '工作台客户端构建失败')
const clientCode = await client.outputs[0]!.text()
await writeFile(join(dist, 'client.js'), [
  'window.__ModuleLoader__.load({ id: "@lyapunov/dsh-plugin", factory(require) {',
  'const module = { exports: {} }; const exports = module.exports;',
  clientCode,
  'return module.exports; } });',
].join('\n'))

const assetBake = join(root, 'packages/asset-bake/src')
const geometry = await Bun.build({
  entrypoints: [join(assetBake, 'geometry-worker.ts')],
  outdir: dist,
  target: 'node',
  format: 'esm',
})
if (!geometry.success) throw new AggregateError(geometry.logs, '几何 worker 构建失败')
for (const name of ['bake.py', 'geometry_stream.py', 'point_tiled.py', 'point_surface.py']) {
  await cp(join(assetBake, name), join(dist, name))
}

for (const name of ['scene-kit', ...providerEntries]) {
  const source = join(root, 'packages', name, 'src')
  if (!existsSync(source)) continue
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.py')) {
      await cp(join(source, entry.name), join(stage, 'packages', name, 'dist', entry.name))
    }
  }
}

for (const relative of [
  'packs', 'packages/sim-mujoco/python', 'packages/sim-contract/python', 'packages/lyapunov-shell/python',
  'packages/desktop/renderer/fonts', 'packages/robot-workflows/python',
  'packages/sim-isaac/python', 'packages/sim-newton/python',
  'packages/benchmark-libero/python', 'packages/benchmark-gymnasium/python',
  'packages/teleop-capture/python', 'packages/policy-registry/python',
  'packages/scene-kit/materials', 'packages/lyapunov-workspace/assets/decoder', 'materials',
]) {
  if (!existsSync(join(root, relative))) continue
  await cp(join(root, relative), join(stage, relative), {
    recursive: true,
    filter: path => !path.includes('__pycache__') && !/(?:^|\/)_staging\d*(?:\/|$)/.test(path),
  })
}

for (const dir of workerConsumerDirectories) {
  for (const name of ['bake.py', 'geometry_stream.py', 'point_tiled.py', 'point_surface.py', 'geometry-worker.js']) {
    await cp(join(dist, name), join(dir, name))
  }
}

for (const name of ['skill-campaign', 'skill-debug', 'skill-verify']) {
  const src = join(root, '.agents/skills', name)
  if (existsSync(src)) await cp(src, join(stage, 'skills', name), { recursive: true })
}
for (const [packageName, directoryName] of [['lyapunov-shell', 'workbench'], ['blender', 'blender']]) {
  const src = join(root, 'packages', packageName, 'skills')
  if (existsSync(src)) await cp(src, join(stage, 'skill-groups', directoryName), { recursive: true })
}

const avatarRoot = process.env.LYAPUNOV_PACKAGED_AVATAR_ROOT
if (avatarRoot) {
  const source = resolve(avatarRoot)
  const catalog = await readFile(join(source, 'catalog.json'), 'utf8')
  JSON.parse(catalog)
  await cp(source, join(stage, 'packages/human-crowd/assets/rocketbox'), { recursive: true })
}

for (const name of ['package.json', 'cordis.patch.yml', 'README.md']) {
  await cp(join(directory, name), join(stage, name))
}
await cp(join(directory, 'locale'), join(stage, 'locale'), { recursive: true })
await cp(join(root, 'packages/desktop/icons/lyapunov.png'), join(stage, 'icon.png'))

for (const relative of [
  'distribution/linux/install-provider', 'distribution/linux/doctor.mjs', 'distribution/linux/sandbox.mjs',
  'distribution/linux/register-managed-sdk.mjs', 'packages/lyapunov-product-bundle/src/sdk-python.mjs',
  'packages/asset-bake/requirements.txt', 'packages/asset-bake/requirements-common.txt',
]) {
  await cp(join(root, relative), join(stage, relative))
}

const mamba = process.env.LYAPUNOV_PLUGIN_MICROMAMBA_DIR
if (mamba) {
  const target = join(stage, 'runtime/micromamba')
  await mkdir(target, { recursive: true })
  for (const file of ['micromamba', 'LICENSE']) await cp(join(mamba, file), join(target, file))
}

await cp(join(root, 'LICENSE'), join(stage, 'LICENSE'))
await cp(join(root, 'UPSTREAM_LOCK.json'), join(stage, 'UPSTREAM_LOCK.json'))

const manifest = JSON.parse(await readFile(join(stage, 'package.json'), 'utf8'))
if (!noPack) {
  const result = spawnSync('npm', ['pack', stage, '--ignore-scripts', '--pack-destination', output], { stdio: 'inherit' })
  if (result.status !== 0) throw new Error('打包失败：' + String(result.error ?? result.status))
  console.log('插件归档：' + join(output, manifest.name.slice(1).replace('/', '-') + '-' + manifest.version + '.tgz'))
}
console.log('暂存目录：' + stage)
