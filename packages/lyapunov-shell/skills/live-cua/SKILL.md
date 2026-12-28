---
name: live-cua
description: Use Lyapunov's Freefall and DeskDive-style Linux streaming Computer Use (live_cua_windows/start/observe/act/point/decide/steer/set_mode/run_task/task_status/tasks/status/stop) for warm JPEG ring-buffer streaming, 4-mode safety gating, DSL bursts, AT-SPI pointing, and out-of-band mid-flight stop/steer.
---

# 实时流式桌面操控（Live CUA · Freefall / DeskDive 模式）

当需要低延迟、连续观察、带安全门控的桌面操控时，使用 Lyapunov 内置的 `live_cua_*` 工具（同时可作为独立 MCP `lyapunov-live-cua-mcp` 发布和接入）：

1. **先选作用域再启动**：先用 `live_cua_windows` 列出窗口，再用 `live_cua_start` 指定 `windowId` / `appId` / `title` / `monitor`（或显式 `fullScreen: true`）。默认模式为 **`dry-run`**（只校验与预览、不注入系统输入）；需实际执行时再显式 `mode: "background"` 或 `mode: "drive"`，或空闲时用 `live_cua_set_mode` 切换。
2. **零等待观察与零副作用判断**：`live_cua_observe` 从温热 JPEG 环形缓冲取最新帧、帧龄和 SHA-256 变化标记；`live_cua_decide` 在不操作桌面的前提下对当前窗口与 AT-SPI 树做 `predicate` / `choice` / `score` 判定。
3. **DSL 批量动作与语义点击**：`live_cua_act` 支持结构化 `actions` 或 Freefall 风格 `lines`（如 `click 500 320`、`type "hello"`、`key Return`、`point "Apply"`），支持 `pixel` / `unit` (`[0..1]`) / `norm1000` (`[0..1000]`) 坐标与原生 `run_batch`；破坏性快捷键与危险命令会被安全门拦截（返回 `needs_confirmation`，需显式 `confirmDestructive: true`，密钥令牌永不自动输入）。`live_cua_point` 支持按自然标签语义定位。
4. **任务追踪与带外急停改道**：用 `live_cua_run_task` / `live_cua_task_status` / `live_cua_tasks` 管理编号任务；随时调用 `live_cua_steer` 或 `live_cua_stop` 毫秒级打断当前动作串。暂停后恢复执行前需先 `live_cua_observe(fresh: true)` 核对新画面。
