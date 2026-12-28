# Lyapunov DSH 插件（`@lyapunov/dsh-plugin`）

`@lyapunov/dsh-plugin`（`0.4.0-alpha.1`）将 Lyapunov 完整三维场景与机器人能力封装为官方 DeepSeek Harness（DSH `0.4.0-rc.1`）标准 Bundle 插件，可直接安装到未修改的官方 DSH Web Profile 中（macOS/Windows 同时原生复用 DSH 内置 Computer Use `ui-cua`）。

**0.4.0 Alpha 1 请谨慎升级。** 建议在单独的 Web Profile 中验证任务对话、策略绑定和场景导入。详见[本版更新](../../docs/releases/0.4.0-alpha.1.md)。

## 核心能力

- **三维场景与工作台**：在官方 DSH Web 右侧栏提供「场景工作台」（WebGL Viewer、资产库、对象属性编辑、相机/拍摄/录制/回放、批注、物理面板、浏览器 64 MiB 单文件 GLB 拖放与上传），复用 DSH 原生会话、工具管线、文件与终端。
- **多引擎物理仿真**：支持 MuJoCo 3.13、Isaac Sim 6.0.1、Newton (Warp) 1.6 与 LIBERO/Gymnasium 评测环境，可在「设置 → 物理引擎 / 机器人库」查看本机 SDK 状态并切换偏好。
- **控制画布**。选择机器人实例可分别加载 Policy、VLA、WAM、S2、S1、S0 与内置 SkyDive 式直控。可以拖动策略节点编排控制链，五套 G1 模板均可生成受限动作程序。直控通过 `robot_direct` 使用最新人工目标与当前关节反馈。可选会话模型按步建议动作，S0 程序可调用已匹配的策略。
- **3DGS 重建**。在工作台选择重建，或将多张照片或一段视频拖入对话框。首次使用时可按需安装 Brush 与 COLMAP，数据在工作台主机处理。
- **机械臂、行走策略与人群**：内置 `robot-tools`（关节/轨迹/夹爪/车辆/装配/相机/传感器）、Mink IK、OMPL 运动规划、策略注册与执行（Go1 / G1 / WTW / VLA）、人群仿真与遥操作录制。
- **Agent Graph 与领域工作流**：包含 `campaign_*` 任务编排、`sim_task_check` 物理谓词核验、`campaigns` 原生会话投影（使用官方 `appendPluginRecord`）、Blender 场景/CAD 工具、资产烘焙、SAM3 分割以及按环境变量启用的可选生成（Image / Hunyuan / Marble / Tripo）与分享插件。

## 构建与安装

在 `Dev/` 根目录运行：

```bash
bun run build:dsh-plugin /tmp/opencode/lyapunov-dsh-plugin-out
```

可选构建参数：
- `LYAPUNOV_PACKAGED_AVATAR_ROOT`：随包附带 Rocketbox 人群角色资产及其许可证；
- `LYAPUNOV_PLUGIN_MICROMAMBA_DIR`：随包附带 Linux `micromamba` 与 `LICENSE`。

使用官方 DSH CLI 安装到本地 Web Profile：

```bash
dsh --profile my-lyapunov --from-default-profile web --dump-default-config
dsh plugin --profile my-lyapunov add /path/to/lyapunov-dsh-plugin-0.4.0-alpha.1.tgz
dsh --profile my-lyapunov web
```

也可在 DSH Web 的 **插件 → 添加插件** 中直接安装本地目录或 `.tgz` 归档。

## 数据目录与解释器

- 插件数据目录固定为 `$DSH_HOME/lyapunov`（含 `worlds/`、`assets/`、`robots/`、`catalog/`、`captures/`、`recordings/`、`packs/`、`cache/`、`engine.json`）。
- 物理引擎 Python 可通过环境变量显式指定（`LYAPUNOV_MUJOCO_PYTHON`、`LYAPUNOV_ISAAC_PYTHON`、`LYAPUNOV_NEWTON_PYTHON`、`LYAPUNOV_USD_PYTHON`、`BLENDER_EXECUTABLE`），Linux 上也可在「设置 → 物理引擎 → MuJoCo」托管安装到 `$DSH_HOME/lyapunov/mujoco`。

## 自动化验收

```bash
node distribution/dsh-plugin/smoke.mjs --graph \
  /path/to/dsh/apps/cli/lib/bin.js \
  /path/to/lyapunov-dsh-plugin-0.4.0-alpha.1.tgz \
  /path/to/mujoco/bin/python \
  /tmp/opencode/dsh-plugin-smoke \
  packages/sim-mujoco/fixtures/arm.xml
```

省略 `--graph` 时运行基础场景、MuJoCo 机械臂关节运动、录制与保存重开检查。
