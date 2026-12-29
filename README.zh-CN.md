<p align="center"><img src="packages/desktop/icons/lyapunov.png" width="76" alt="Lyapunov" /></p>

# Lyapunov · 0.4.0 Alpha 1

[English](README.md) · **简体中文**　｜　[本版更新](docs/releases/0.4.0-alpha.1.md) · [机器人控制指南](docs/ROBOT_DIRECT_CONTROL.md) · [3DGS 重建](docs/RECONSTRUCTION_3DGS.md) · [开发指南](development/README.md)

**在同一张三维场景里，让机器人听懂任务、执行动作，再用相机和物理回执检查结果。** Lyapunov 将 Agent 会话、机器人仿真、策略编排和三维创作放在同一个桌面工作台。

> [!WARNING]
> **0.4.0 Alpha 1 是重大升级，请谨慎升级。** 升级前请备份工作区、控制画布、策略配置和自定义模型设置。建议保留现有安装，先用工作区副本跑一次「原地站稳 → 短距前行 → 中途改令」，确认机器人绑定、相机与停止操作符合预期后，再迁移常用项目。

[下载 0.4.0 Alpha 1](https://github.com/ManfredCh/Lyapunov/releases/tag/v0.4.0-alpha.1) · [Linux 与 macOS 安装](https://vorynel.com/lyapunov/) · [操作手册](https://vorynel.com/lyapunov/manual.html) · [问题反馈](https://github.com/ManfredCh/Lyapunov/issues)

## 这次升级，从机器人任务开始

在场景顶栏打开 **任务对话**。左侧主会话保留任务背景，右侧并排显示目标对话和执行记录。你可以边看机器人运行，边在多行输入框修改目标。

![深色工作台中，主会话旁的 MuJoCo 场景显示 Unitree G1。](docs/images/g1-workbench-dark-en.png)

| 你想做什么 | 从这里开始 | 这一版可以做什么 |
| --- | --- | --- |
| 下达任务，随时改令 | 场景顶栏 → 任务对话 | 输入多段中英文指令，查看逐轮观测、决策摘要、动作与回执，接管或停止执行 |
| 把技能搭成一条控制链 | 机器人实例 → 控制画布 | 拖入机器人、策略和技能，连接节点，自动检查编译结果，保存草稿或导出代码 |
| 让机器人跟随目标 | S1 → 视觉跟随 | 输入“椅子”“水瓶”等开放词汇，或按颜色跟踪；根据目标位置和面积对齐、接近、保持并重获目标 |
| 持续巡检 | 任务对话 → 会话模型 → 自动循环 | 逐轮读取最新状态，可选发送机身画面。设置轮数和时间预算，运行中可更新目标 |
| 从实拍素材搭建环境 | 右侧 3DGS 重建，或拖入对话框 | 用照片或视频解算相机、训练高斯、检查注册视角并将结果放回场景 |
| 为场景制作物体 | 右侧资产生成器 → sand3d | 用自然语言生成参数或手动填写尺寸，预览、导出并放置模型 |

## 试一次 G1 任务

1. **放入机器人。** 选择工作区，创建 MuJoCo 物理工作区。在机器人库中加入 Unitree G1，放置后等待场景同步。
2. **准备策略。** 选择场景中的 G1，绑定匹配的行走策略。打开控制画布，选择「原地站稳」或「短距前行」。按提示准备 G1，然后点击「检查绑定」。
3. **发送主目标。** 打开「任务对话」，选择「沿用画布」，输入下面的指令。Enter 换行，Ctrl / ⌘ + Enter 提交。

   > 前进 1.2 秒，再左转 1 秒，最后站稳 1 秒。

4. **中途接管。** 在前进期间发送“立即改为右转 1.4 秒”。在「执行记录」中查看旧目标取消、新动作和实际物理步。也可直接点「停止」。
5. **开启视觉巡检。** 选择已配置的会话模型，按需打开「发送机身画面」和「自动循环」。设置轮数、时限后再提交任务。例如“持续向左巡视，观察机身画面，直到我修改方向或要求停止”。

自动循环支持 **1–256 轮、1–1,800 秒**。先到的预算决定停止时刻，人工改令沿用剩余预算。相机授权和 S1 本机视觉服务分别配置。使用外部会话模型时，所选服务会接收授权的输入并可能计费。

## 自由画布与连续控制

![控制画布中，S2 决策与策略连接至 S0 控制器，驱动 Unitree G1。](docs/images/g1-canvas-dark-en.png)

从空白画布或五个 G1 模板开始。**原地站稳、短距前行、前进后退、左转校向、侧移回正**覆盖站立、直行、换向和横移。拖动节点调整布局，连线决定执行顺序。可以从目标生成 S1 技能、重新编排，或直接编辑 S0 动作程序。

```text
WAM ──→ S2 ──→ S1 站稳 ──→ S1 前进 ──→ S0 ──→ G1
                                       ↑
                                    Policy
```

| 组件 | 如何使用 |
| --- | --- |
| **S2 · 任务决策** | 选择内置反馈、会话模型、自定义规则或 GitHub 参考适配。明确的顺序动作可在当前动作执行中预取下一段；依赖结果的分支等待新观测 |
| **S1 · 技能与视觉** | 组合站稳、前进、侧移、转向和自定义技能。视觉跟随使用多帧确认、遮挡保持、过期帧拦截和目标重捕 |
| **S0 · Code as Policy** | 检查时长、方向、速度和单位，按段连续执行。可导入 `.cap`、`.txt`，也可导出当前链的动作程序 |
| **Policy · 行走策略** | 独立登记本地权重或完整策略包，核对关节与动作维度，按机器人和世界绑定复用常驻推理进程 |
| **VLA · 视觉语言动作** | 单独管理视觉动作权重、SmolVLA 目录、LIBERO 缓存或会话视觉模型，并选择输入机位 |
| **WAM · 短时预测** | 配置预测时域和运动约束，查看动作的短时位移及转角预测 |

**G1 运动过渡**针对标准 MuJoCo 12 自由度行走策略加入了髋踝反向制动、支撑脚与步态相位判断、同一巡视意图下的连续转向历史复用。人工改令优先撤销旧动作的下发资格，已提交的在途动作保留回执。

**内置 SkyDive 式直控**支持离线指令、会话决策和手写程序。画布可以撤销、重做、保存草稿及导入导出 JSON。S2 来源页提供 RoboBrain 2.5、Spatial-Interactor、Molmo 3 和 HY-Embodied 等项目入口。见[加载与控制示例](docs/ROBOT_DIRECT_CONTROL.md)。

## 从影像和文字制作场景

### 照片或视频 → 3DGS 环境

把 8–4,096 张 JPG、PNG、WebP 照片或一段 MP4、MOV、MKV、WebM 视频拖进对话框，选择「用于 3DGS 重建」。首次使用按需安装 **Brush** 和 **COLMAP** 相关环境。Linux x64 工作台提供快速预览、长序列、无序照片和增量求解选项，可调整抽帧、分辨率和训练步数。

重建结束后检查注册视角，导入高斯 PLY，选择位置并从已解算的相机视角查看。用于物理接触前，请校准比例并补齐碰撞几何。[重建指南](docs/RECONSTRUCTION_3DGS.md)

### 描述或参数 → 可放置资产

在 **sand3d 资产生成器**中输入“长 1.2 米、宽 60 厘米、高 75 厘米的棕色桌子”，用会话模型生成参数，或直接选择安装板、桌子、铰链门、长方体模板。核对毫米尺寸和颜色后生成。可预览 GLB，下载 GLB、USDA 或 URDF + OBJ 压缩包，并把资产导入素材库。

## 工作台与开发环境

- **工作台**将文件、代码、终端、场景、相机、录制、标注与 [Agent Graph](docs/AGENT_GRAPH.md) 放在同一工作区。可搭配 MuJoCo、[Isaac Sim](docs/isaac-setup.md)、Newton 和 Blender。
- **模型与下载**支持独立设置界面语言和下载区域。选择 `zh_CN` 或 `en_US` 后，模型卡、Python 包和外部工具使用对应来源。已安装组件继续沿用原版本。
- **运行底座**升级至 DeepSeek Harness `0.4.0-rc.1`，同步更新 [DSH 插件](distribution/dsh-plugin/README.md)、访客会话配置与本地模型接入。
- **实时交互**新增连续动作流的启动、追加、重定向、状态和停止接口。[Linux Live CUA](packages/live-cua/README.md) 提供持续取帧、语义定位、动作队列和人工抢占。

### 从源码开始

准备 Git、Node.js 24、Bun 和 pnpm。两个仓库使用相同的源码布局。以下示例检出公开 Alpha 标签。

```sh
git clone --branch v0.4.0-alpha.1 --single-branch https://github.com/ManfredCh/Lyapunov.git
cd Lyapunov
export HF_ENDPOINT=https://hf-mirror.com
node script/bootstrap.mjs
bun run build:desktop
```

| 开发入口 | 说明 |
| --- | --- |
| [开发指南](development/README.md) · [开发标准](docs/DEVELOPMENT_STANDARDS.md) | 源码启动、依赖、测试和构建 |
| [策略与任务工作流](packages/robot-workflows/src/) · [运行时](packages/policy-registry/src/) | 任务循环、技能编译、控制和策略适配 |
| [工作台](packages/lyapunov-shell/src/) · [仿真接口](packages/sim-contract/src/) | 侧页、控制画布、机位和物理回执 |
| [版本记录](docs/releases/) · [贡献说明](CONTRIBUTING.md) | 版本变更和协作方式 |

## 团队与许可

**出品**　[杭州奇异宇宙人工智能有限公司](https://vorynel.com/?lang=zh) · **赞助**　[浙江大学建筑设计研究院有限公司（UAD）](https://www.uad.com.cn/)

**作者**　Mingjun Cheng、Zongjian Ding、Yudong Gao、[Yi Yang](https://github.com/SANS-223)、Lidong Chen、Jiale Liu、Xinling Yu

感谢 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)、[Cordis](https://arxiv.org/abs/2608.25512) 和开源社区。欢迎在 [Discussions](https://github.com/ManfredCh/Lyapunov/discussions) 讨论用法，通过 [Issues](https://github.com/ManfredCh/Lyapunov/issues) 提交可复现问题，或[邮件联系](mailto:voryneltech@gmail.com)。

© 2026 Vorynel Co., Ltd.　[Apache License 2.0](LICENSE) · [版权与第三方声明](NOTICE)。独立组件、机器人资产、模型和服务适用各自许可。
