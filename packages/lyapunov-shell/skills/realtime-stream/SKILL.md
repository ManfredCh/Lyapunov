---
name: realtime-stream
description: 需要机器人直接控制、S2 人类重点指令、S0 Code as Policy、Policy 与 VLA 交接、实时改目标或撤销控制时使用 robot_direct 和 realtime_stream 系列工具。
---

# 全双工实时流式控制（Realtime Stream）

## 优先使用实例直控

从当前会话读取实际场景、场景版本、世界、代次和机器人。通过 `robot_direct` 的 `input` 传 `sceneId`、`expectedRevision`、`worldId`、`expectedGeneration` 和 `entityId`。先用 `action: "status"` 看是否已有人工控制。人工目标优先，禁止通过其它运动工具挤占正在执行的实例。

1. `load` 传入 `profile`，例如 `{"planner":"local","program":"home()"}`。只预检并记录初始关节。需要 Policy 或 VLA 时，对应 `policy` 或 `vla` 字段传已准备且匹配的 `provider/modelId/revision`。不得把裸权重、另一机型的适配器或通用视觉建议当作已匹配的策略。
2. 得到当前实例的 `controlId` 后用 `start` 运行，`focus` 可写“运行程序”、具体关节目标或分行动作。可用原语包括 `move("joint1",0.1)`、`shift("joint1",-0.1)`、`home()`、`grip(0.03)`、`tcp(0,0,0.02)`、`wait(0.1)`、`check("joint1",0.1,0.02)`、`policy(1,0.1,0,0)`、`vla(0.15)`。先确认真实关节名称与单位。
3. `steer` 替换当前目标和剩余动作。`stop` 优先撤销，等物理停止回执，不自动恢复旧动作。`unload` 仅卸载非活动控制器。模型与相机输入只能由人在界面上显式授权。
4. 状态读回区分末帧、动作完成和任务成功。最多 90 秒、32 个原语、8 次模型决策。不得用循环批量重发绕开预算。

## 低层实时轨迹

子集轨迹必须传 `partialJointVector: true`。未列出的关节保留上次控制量。读取 `currentPositions` 和 `plannedPositions` 时区分实测姿态与规划参考。

在已有打开的物理世界（`sim_open`）和已描述的机器人（`robot_describe`）上，使用 `realtime_stream_*` 工具执行类似 Skydive 的全双工流式控制：

1. **先动后补（Start-Early）**：先用 `realtime_stream_start` 下发第一段目标（`target: { kind: "joint", positions: [...] }`）立即启动有界加加速度（C² OTG）控制，无需等待整条多步计划算完。
2. **中途平滑改目标（Mid-Flight Redirect）**：当用户改变意图或观测到目标偏移时，直接调用 `realtime_stream_redirect` 替换当前目标，控制器会从当前实时速度与加速度平滑过渡，不急停回零、不越过关节限位，并在回执中给出实测 `lastRedirectLatencyMs`。
3. **流式追加阶段（Full-Duplex Push）**：运动进行中随时用 `realtime_stream_push` 追加后续 `joint` 或 `gripper` 阶段（`emptyGraspThresholdM` 可在抓空时切入 `recovery-required` 而不伪报抓取成功）。
4. **状态核对与停止边界**：
   - `realtime_stream_status` 中的 `targetReached` 仅表示控制器关节到位，不等于物理任务达成；任务成败以真实物理观测和 `sim_task_check` 为准。
   - `realtime_stream_stop` 立即停止流与执行器，但不关闭物理世界，也不改动 Scene 文档。
   - 严禁读取仿真器真值作弊（`zeroOracle: true`），只基于机器人本体关节与标定相机观测闭环。
