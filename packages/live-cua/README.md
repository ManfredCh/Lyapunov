# `@lyapunov/live-cua` (`lyapunov-live-cua-mcp`)

Apache-2.0 Linux real-time streaming Computer Use MCP server and DeepSeek Harness / Lyapunov plugin, combining **Freefall**'s safety & task ergonomics with **DeskDive**'s out-of-band preemption and low-latency capture model on top of `computer-use-linux` (`>= v0.7.72`).

## Highlights

- **Warm Continuous Frame Stream:** Keeps one persistent `computer-use-linux mcp` process per stream and streams compact JPEG/PNG frames into an in-memory ring buffer with SHA-256 change detection (`live_cua_observe` reads immediately without waiting for cold spawns).
- **Freefall 4-Mode Safety Gate & Destructive Confirmation:** Defaults to `dry-run` (`dry-run` | `guide` | `background` | `drive`). Blocks destructive shortcuts (`Alt+F4`, `Ctrl+Q`, `Ctrl+Alt+Del`, `Shift+Delete`), dangerous shell commands (`rm -rf`, `sudo`, `mkfs`), and credential-like tokens unless explicitly confirmed (`confirmDestructive: true`, while secrets are never auto-typed).
- **Line-Oriented Command DSL & Normalized Coordinates:** `live_cua_act` accepts structured actions or concise DSL lines (`click 500 320`, `type "hello"`, `key Ctrl+L`, `scroll down 2`, `drag 100 200 to 400 500`, `point "Apply"`, `wait 150`) in `pixel`, `unit` (`[0..1]`), or `norm1000` (`[0..1000]`) coordinates, plus native `run_batch` acceleration.
- **Freefall Semantic Pointing, Decisions & Task Queue:** `live_cua_point` (AT-SPI label targeting), `live_cua_decide` (`predicate` / `choice` / `score` without acting), and `live_cua_run_task` / `live_cua_task_status` / `live_cua_tasks`.
- **DeskDive Out-of-Band Preemptive `stop` & `steer`:** Incoming `live_cua_stop` and `live_cua_steer` JSON-RPC calls bypass the serial stdio queue immediately to abort an active burst in milliseconds, bump `generationId`, and enforce a fresh frame before resuming actions.
- **Zero Runtime npm Dependencies:** Pure Node 24+ / Bun ESM; independently publishable as an npm MCP package and bundled natively inside `@lyapunov/dsh-plugin`.

## Standalone MCP CLI Usage

```sh
# 1. Check Linux display session & computer-use-linux readiness
npx lyapunov-live-cua-mcp doctor --json

# 2. Print ready-to-paste MCP server config for Claude Code / Codex / OpenCode / Cursor / DSH
npx lyapunov-live-cua-mcp print-config

# 3. Run stdio MCP server (default)
npx lyapunov-live-cua-mcp mcp
```

### Example MCP Host Configuration

```json
{
  "mcpServers": {
    "lyapunov-live-cua": {
      "command": "npx",
      "args": ["-y", "@lyapunov/live-cua", "mcp"]
    }
  }
}
```

## Tools (13)

`live_cua_windows`, `live_cua_start`, `live_cua_observe`, `live_cua_act`, `live_cua_point`, `live_cua_decide`, `live_cua_steer`, `live_cua_set_mode`, `live_cua_run_task`, `live_cua_task_status`, `live_cua_tasks`, `live_cua_status`, `live_cua_stop`.

## License

Apache-2.0 © 2026 Vorynel Co., Ltd. Uses `agent-sh/computer-use-linux` (MIT) as an external Linux desktop backend binary.
