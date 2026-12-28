#!/usr/bin/env node
/**
 * Standalone CLI for `@lyapunov/live-cua` (`lyapunov-live-cua-mcp`).
 *
 * Subcommands:
 *  - `mcp` (default)  : Run the Freefall + DeskDive-style stdio JSON-RPC MCP server.
 *  - `doctor [--json]`: Check Linux display session and pinned `computer-use-linux` readiness.
 *  - `print-config`   : Print non-destructive MCP server config for OpenCode / Claude Code / Codex / DSH.
 */
import { resolve } from 'node:path'
import { ComputerUseLinuxMcpDriver, runLinuxDriverDoctor } from './linux-driver.ts'
import { LiveCuaMcpServer, MCP_SERVER_NAME, MCP_SERVER_VERSION } from './mcp-server.ts'

const args = process.argv.slice(2)
const command = args[0] && !args[0].startsWith('-') ? args[0] : 'mcp'

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write([
    `${MCP_SERVER_NAME} v${MCP_SERVER_VERSION} — Freefall + DeskDive-style Linux streaming Computer Use MCP server`,
    '',
    'Usage:',
    '  lyapunov-live-cua-mcp [mcp]          Run stdio MCP server (default)',
    '  lyapunov-live-cua-mcp doctor [--json] Check desktop display & computer-use-linux readiness',
    '  lyapunov-live-cua-mcp print-config   Print ready-to-paste MCP server JSON for hosts',
    '',
    'Environment:',
    '  COMPUTER_USE_LINUX_BIN               Explicit path to computer-use-linux (>= v0.7.72)',
    '  DISPLAY / WAYLAND_DISPLAY            Target graphical Linux session',
    '',
  ].join('\n'))
  process.exit(0)
}

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(`${MCP_SERVER_VERSION}\n`)
  process.exit(0)
}

if (command === 'doctor') {
  const report = runLinuxDriverDoctor()
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  process.exit(report.ready ? 0 : 1)
}

if (command === 'print-config') {
  const scriptPath = resolve(process.argv[1] ?? import.meta.filename)
  const config = {
    mcpServers: {
      'lyapunov-live-cua': {
        command: process.execPath,
        args: [scriptPath, 'mcp'],
      },
    },
  }
  process.stdout.write(JSON.stringify(config, null, 2) + '\n')
  process.exit(0)
}

if (command !== 'mcp') {
  process.stderr.write(`Unknown command '${command}'. Expected one of: mcp, doctor, print-config\n`)
  process.exit(2)
}

const server = new LiveCuaMcpServer(() => new ComputerUseLinuxMcpDriver())
const shutdown = async () => {
  await server.dispose()
  process.exit(0)
}
process.once('SIGINT', () => { void shutdown() })
process.once('SIGTERM', () => { void shutdown() })

await server.serveStreams(process.stdin, process.stdout)
