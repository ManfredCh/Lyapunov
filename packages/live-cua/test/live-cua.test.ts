/**
 * Offline unit, safety gate, DSL, Cordis plugin, and stdio MCP preemption tests for @lyapunov/live-cua.
 * Covers Freefall 4-mode safety & destructive confirmation, DSL + normalized coords, semantic point,
 * zero-side-effect decide, numbered tasks, fresh-frame-after-stop guard, and DeskDive out-of-band MCP stop.
 */
import { expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import Commands from '@deepseek-ai/dsh-commands'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { parseDslLines } from '../src/dsl.ts'
import { evaluateActionSafety } from '../src/safety.ts'
import { LiveCuaRegistry } from '../src/session.ts'
import { LiveCuaMcpServer } from '../src/mcp-server.ts'
import { apply as applyLiveCua } from '../src/plugin.ts'
import type { LiveCuaAction, LiveCuaCaptureRequest, LiveCuaDriver, LiveCuaScope } from '../src/types.ts'

function createFakeDriver(options: {
  supportsBatch?: boolean
  actionDelayMs?: number
  appStateText?: string
} = {}) {
  let captureCounter = 0
  let visualState = 'initial'
  let disposed = false
  const executed: Array<{ kind: string; action?: LiveCuaAction; batchCount?: number; scope: LiveCuaScope }> = []

  const driver: LiveCuaDriver = {
    name: 'fake-live-cua-driver',
    platform: 'linux',
    supportsBatch: options.supportsBatch ?? true,
    async captureFrame(request: LiveCuaCaptureRequest) {
      captureCounter += 1
      const payload = Buffer.from(`frame:${visualState}:${request.format}:${request.scope.appId ?? request.scope.monitor ?? 'full'}`).toString('base64')
      return {
        mimeType: request.format === 'png' ? 'image/png' : 'image/jpeg',
        dataBase64: payload,
        width: 1000,
        height: 500,
        caption: `capture #${captureCounter} (${visualState}) 1000x500`,
      }
    },
    async executeAction(action, scope, signal) {
      if (options.actionDelayMs) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) return reject(new Error('ABORTED'))
          const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, options.actionDelayMs)
          const onAbort = () => { clearTimeout(t); reject(new Error('ABORTED')) }
          signal.addEventListener('abort', onAbort, { once: true })
        })
      }
      if (signal.aborted) throw new Error('ABORTED')
      executed.push({ kind: action.kind, action, scope })
      visualState = `after:${action.kind}:${executed.length}`
      return { ok: true, detail: `ran ${action.kind}` }
    },
    async executeBatch(actions, scope) {
      executed.push({ kind: 'batch', batchCount: actions.length, scope })
      visualState = `after:batch:${actions.length}`
      return { ok: true, detail: `batch(${actions.length})` }
    },
    async listWindows() {
      return [{ windowId: 42, appId: 'lyapunov', title: 'Lyapunov Workbench', pid: 1234, focused: true }]
    },
    async focusedWindow() {
      return { windowId: 42, appId: 'lyapunov', title: 'Lyapunov Workbench', pid: 1234, focused: true }
    },
    async getAppState() {
      return options.appStateText ?? 'button "Apply" enabled\ntext "Ready to simulate"\ncheckbox "Auto-save" checked'
    },
    async dispose() {
      disposed = true
    },
  }

  return {
    driver,
    executed,
    getCaptureCount: () => captureCounter,
    isDisposed: () => disposed,
    setVisualState: (s: string) => { visualState = s },
  }
}

test('DSL parser supports Freefall/OpenSkydive lines and pixel / unit / norm1000 coordinate scaling', () => {
  const unitParsed = parseDslLines(
    [
      '# comment line',
      'click 0.5 0.25',
      'doubleclick 0.2 0.8',
      'rightclick 0.1 0.1',
      'type "Hello \\"Lyapunov\\""',
      'key Ctrl+Shift+T',
      'scroll down 2 at 0.5 0.5',
      'drag 0.1 0.2 to 0.9 0.8',
      'point "Apply"',
      'wait 150ms',
      'focus',
    ],
    { coordSpace: 'unit', frameWidth: 1000, frameHeight: 500 },
  )
  expect(unitParsed).toHaveLength(10)
  expect(unitParsed[0]).toMatchObject({ kind: 'click', x: 500, y: 125, button: 'left', clickCount: 1 })
  expect(unitParsed[1]).toMatchObject({ kind: 'click', x: 200, y: 400, clickCount: 2 })
  expect(unitParsed[2]).toMatchObject({ kind: 'click', x: 100, y: 50, button: 'right' })
  expect(unitParsed[3]).toMatchObject({ kind: 'type_text', text: 'Hello "Lyapunov"' })
  expect(unitParsed[4]).toMatchObject({ kind: 'press_key', key: 'Ctrl+Shift+T' })
  expect(unitParsed[5]).toMatchObject({ kind: 'scroll', direction: 'down', pages: 2, x: 500, y: 250 })
  expect(unitParsed[6]).toMatchObject({ kind: 'drag', startX: 100, startY: 100, endX: 900, endY: 400 })
  expect(unitParsed[7]).toMatchObject({ kind: 'point', instruction: 'Apply' })
  expect(unitParsed[8]).toMatchObject({ kind: 'sleep', ms: 150 })
  expect(unitParsed[9]).toMatchObject({ kind: 'activate_window' })

  const norm1000 = parseDslLines(['click 250 500'], { coordSpace: 'norm1000', frameWidth: 1200, frameHeight: 800 })
  expect(norm1000[0]).toMatchObject({ kind: 'click', x: 300, y: 400 })
})

test('Freefall 4-mode safety gate defaults to dry-run, blocks destructive chords until confirmed, and never types secrets', async () => {
  expect(evaluateActionSafety({ kind: 'press_key', key: 'Alt+F4' }, 'drive').needsConfirmation).toBe(true)
  expect(evaluateActionSafety({ kind: 'press_key', key: 'Alt+F4' }, 'drive', { confirmDestructive: true }).allowed).toBe(true)
  expect(evaluateActionSafety({ kind: 'type_text', text: 'rm -rf /tmp/x' }, 'drive').needsConfirmation).toBe(true)
  // Secrets are ALWAYS blocked even with confirmDestructive=true
  expect(evaluateActionSafety({ kind: 'type_text', text: 'sk-1234567890abcdefghijklmnop' }, 'drive', { confirmDestructive: true }).allowed).toBe(false)

  const fake = createFakeDriver()
  const registry = new LiveCuaRegistry(() => fake.driver)

  // Default mode is dry-run: zero OS side effects
  const started = await registry.start('s-safe', { scope: { appId: 'lyapunov' }, config: { fps: 1 } })
  expect(started.mode).toBe('dry-run')

  const dry = await registry.act('s-safe', {
    streamId: started.streamId,
    lines: ['click 500 250', 'point "Apply"'],
  })
  expect(dry.status).toBe('dry-run')
  expect(dry.executedCount).toBe(0)
  expect(fake.executed).toHaveLength(0)

  // Switch to drive mode
  const switched = registry.setMode('s-safe', started.streamId, 'drive')
  expect(switched.mode).toBe('drive')
  expect(switched.generationId).toBe(2)

  // Destructive shortcut is blocked with needs_confirmation
  const blocked = await registry.act('s-safe', {
    streamId: started.streamId,
    lines: ['key Ctrl+Q'],
  })
  expect(blocked.status).toBe('needs_confirmation')
  expect(blocked.confirmationRequired?.rule).toBe('CLOSE_WINDOW_CHORD')
  expect(fake.executed).toHaveLength(0)

  // Confirmed destructive shortcut executes cleanly
  const confirmed = await registry.act('s-safe', {
    streamId: started.streamId,
    lines: ['key Ctrl+Q'],
    confirmDestructive: true,
  })
  expect(confirmed.status).toBe('completed')
  expect(confirmed.executedCount).toBe(1)

  await registry.disposeAll()
})

test('Freefall point, decide, numbered tasks, and fresh-frame-after-stop guard work end to end', async () => {
  const fake = createFakeDriver()
  const registry = new LiveCuaRegistry(() => fake.driver)

  const windows = await registry.listWindows('s-ff')
  expect(windows[0]?.appId).toBe('lyapunov')

  const started = await registry.start('s-ff', {
    scope: { appId: 'lyapunov' },
    mode: 'drive',
    config: { fps: 0.5 },
  })

  // Zero-side-effect decide (predicate / choice / score)
  const decision = await registry.decide('s-ff', {
    streamId: started.streamId,
    questions: [
      { name: 'hasApply', kind: 'predicate', instructions: 'Is Apply button visible?', pattern: 'Apply' },
      { name: 'stateChoice', kind: 'choice', instructions: 'Current state', options: ['Paused', 'Ready to simulate'] },
      { name: 'readiness', kind: 'score', instructions: 'Ready to simulate Apply', levels: 5 },
    ],
  })
  expect(decision.answers[0]?.value).toBe(true)
  expect(decision.answers[1]?.value).toBe('Ready to simulate')
  expect(decision.answers[2]?.value).toBe(5)
  expect(fake.executed).toHaveLength(0)

  // Semantic point
  const pointed = await registry.point('s-ff', { streamId: started.streamId, instruction: 'Click the "Apply" button' })
  expect(pointed.status).toBe('completed')
  expect(pointed.executedCount).toBe(1)

  // Tracked numbered task
  const task = await registry.runTask('s-ff', {
    streamId: started.streamId,
    text: 'Type command and confirm',
    lines: ['click 0.5 0.5', 'type "ok"'],
    coordSpace: 'unit',
  })
  expect(task.id).toBe(1)
  expect(task.state).toBe('done')
  expect(task.outcome).toBe('completed')
  expect(registry.taskStatus('s-ff', started.streamId, 1).outcome).toBe('completed')
  expect(registry.listTasks('s-ff', started.streamId)).toHaveLength(1)

  // stopActive requires fresh frame before resuming (Freefall rule)
  const paused = await registry.stopActive('s-ff', started.streamId, 'MANUAL_PAUSE')
  expect(paused.freshFrameRequired).toBe(true)
  await expect(registry.act('s-ff', { streamId: started.streamId, lines: ['click 10 10'] }))
    .rejects.toThrow('LIVE_CUA_FRESH_FRAME_REQUIRED')

  // Fresh observe unlocks resume
  await registry.observe('s-ff', { streamId: started.streamId, fresh: true })
  const resumed = await registry.act('s-ff', { streamId: started.streamId, lines: ['click 10 10'] })
  expect(resumed.status).toBe('completed')

  await registry.disposeAll()
})

test('DeskDive-style stdio MCP server preempts slow live_cua_act out-of-band when live_cua_stop arrives mid-burst', async () => {
  const fake = createFakeDriver({ actionDelayMs: 80 })
  const server = new LiveCuaMcpServer(() => fake.driver, 'mcp-test')
  const clientToServer = new PassThrough()
  const serverToClient = new PassThrough()

  const replies = new Map<number, Record<string, unknown>>()
  const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
  let buf = ''
  serverToClient.on('data', chunk => {
    buf += chunk.toString('utf8')
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const msg = JSON.parse(line) as Record<string, unknown>
      if (typeof msg.id === 'number') {
        replies.set(msg.id, msg)
        const w = waiters.get(msg.id)
        if (w) { waiters.delete(msg.id); w(msg) }
      }
    }
  })

  const waitReply = (id: number) =>
    replies.has(id)
      ? Promise.resolve(replies.get(id)!)
      : new Promise<Record<string, unknown>>(resolve => { waiters.set(id, resolve) })

  const send = (id: number, method: string, params: Record<string, unknown>) => {
    clientToServer.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    return waitReply(id)
  }

  const serving = server.serveStreams(clientToServer, serverToClient)

  const init = await send(1, 'initialize', { protocolVersion: '2025-11-25' })
  expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe('lyapunov-live-cua-mcp')

  const list = await send(2, 'tools/list', {})
  const tools = (list.result as { tools: Array<{ name: string }> }).tools.map(t => t.name)
  expect(tools).toHaveLength(13)
  expect(tools).toContain('live_cua_point')
  expect(tools).toContain('live_cua_decide')
  expect(tools).toContain('live_cua_run_task')
  expect(tools).toContain('live_cua_stop')

  const startReply = await send(3, 'tools/call', {
    name: 'live_cua_start',
    arguments: { scope: { monitor: 0 }, mode: 'drive', config: { fps: 0.5 } },
  })
  const startResult = startReply.result as { content: Array<{ type: string; text?: string; mimeType?: string }> }
  expect(startResult.content.some(c => c.type === 'image' && c.mimeType === 'image/jpeg')).toBe(true)
  const streamId = (JSON.parse(startResult.content[0]!.text!) as { streamId: string }).streamId

  // Launch a slow 6-step burst (6 * 80ms = 480ms), then send out-of-band stop after 100ms!
  const slowAct = send(4, 'tools/call', {
    name: 'live_cua_act',
    arguments: {
      streamId,
      lines: ['click 10 10', 'click 20 20', 'click 30 30', 'click 40 40', 'click 50 50', 'click 60 60'],
    },
  })
  await new Promise(r => setTimeout(r, 100))
  const stopSentAt = performance.now()
  const stopReply = await send(5, 'tools/call', {
    name: 'live_cua_stop',
    arguments: { streamId, closeStream: false, reason: 'EMERGENCY_STOP' },
  })
  const stopAckMs = performance.now() - stopSentAt
  const actReply = await slowAct

  const actPayload = JSON.parse((actReply.result as { content: Array<{ text: string }> }).content[0]!.text) as {
    status: string; executedCount: number; cancelledCount: number
  }
  const stopPayload = JSON.parse((stopReply.result as { content: Array<{ text: string }> }).content[0]!.text) as {
    freshFrameRequired: boolean
  }

  expect(actPayload.status).toBe('preempted')
  expect(actPayload.executedCount).toBeLessThan(6)
  expect(actPayload.cancelledCount).toBeGreaterThan(0)
  expect(stopPayload.freshFrameRequired).toBe(true)
  expect(stopAckMs).toBeLessThan(200)

  clientToServer.end()
  await serving
  expect(fake.isDisposed()).toBe(true)
})

test('Cordis plugin registers all 13 live_cua_* tools and disposes cleanly', async () => {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Commands)
  const fake = createFakeDriver()

  applyLiveCua(ctx, { createDriver: () => fake.driver })
  const toolNames = ctx.tools.getAll().map(t => t.name)
  for (const name of [
    'live_cua_windows',
    'live_cua_start',
    'live_cua_observe',
    'live_cua_act',
    'live_cua_point',
    'live_cua_decide',
    'live_cua_steer',
    'live_cua_set_mode',
    'live_cua_run_task',
    'live_cua_task_status',
    'live_cua_tasks',
    'live_cua_status',
    'live_cua_stop',
  ]) {
    expect(toolNames).toContain(name)
  }

  await ctx.fiber.dispose()
})
