<p align="center"><img src="packages/desktop/icons/lyapunov.png" width="76" alt="Lyapunov" /></p>

# Lyapunov · 0.4.0 Alpha 1

**English** · [简体中文](README.zh-CN.md)　｜　[Release notes](docs/releases/0.4.0-alpha.1.md) · [Robot control](docs/ROBOT_DIRECT_CONTROL.md) · [3DGS reconstruction](docs/RECONSTRUCTION_3DGS.md) · [Development](development/README.md)

**Give a robot a task, watch it move in a 3D scene, and check the result against camera frames and physics feedback.** Lyapunov brings agent conversations, robot simulation, policy design, and 3D authoring into one desktop workspace.

> [!WARNING]
> **Upgrade with care.** Version 0.4.0 Alpha 1 introduces major changes to robot control. Back up your workspace, control graphs, policy settings, and custom model configuration. Keep your current installation and try standing, walking, and redirecting a G1 in a copy of your workspace before migrating active projects.

[Download 0.4.0 Alpha 1](https://github.com/ManfredCh/Lyapunov/releases/tag/v0.4.0-alpha.1) · [Linux and macOS installation](https://vorynel.com/lyapunov/) · [Manual](https://vorynel.com/lyapunov/manual.html) · [Report an issue](https://github.com/ManfredCh/Lyapunov/issues)

## What's new in 0.4.0 Alpha 1

Open **Robot mission** from the scene toolbar. The main conversation keeps the project context. In the mission panel, a multiline editor and two live views let you revise a goal and follow the robot's actions while it runs.

![Unitree G1 in the MuJoCo scene beside the main conversation.](docs/images/g1-workbench-dark-en.png)

| Task | Start here | What you can do |
| --- | --- | --- |
| Give or change a goal | Scene toolbar → Robot mission | Submit a sequence in English or Chinese. Follow observations, decision summaries, actions, and receipts. Redirect or stop a running task |
| Compose a controller | Robot instance → Control canvas | Drag robots, policies, and skills onto the canvas. Connect nodes, inspect the compiled program, save drafts, and export code |
| Follow an object | S1 → Visual tracking | Describe a target such as a chair or bottle, or track a color. Align, approach, hold on loss, and reacquire the target |
| Run a patrol | Mission → Session model → Auto loop | Read fresh state each round, optionally share body camera frames, set round and time limits, and change the goal during execution |
| Reconstruct an environment | 3DGS panel or conversation drop area | Solve cameras from photos or video, train Gaussians, inspect registered views, and place the result in a scene |
| Create scene assets | Asset generator → sand3d | Draft dimensions from a description or set them by hand, preview the model, and export or place it |

## Try a G1 mission

1. **Place the robot.** Select a workspace, create a MuJoCo physics workspace, and add a Unitree G1 from the robot library. Confirm placement and wait for the scene to sync.
2. **Prepare the policy.** Bind a compatible walking policy to the G1. Open the control canvas and choose **Stand still** or **Walk forward**. Prepare the G1 world if prompted, then select **Check**.
3. **Give a goal.** Open **Robot mission**, choose **From canvas**, and enter the command below. Enter inserts a line break. Ctrl / ⌘ + Enter submits the goal.

   > Walk forward for 1.2 seconds, then turn left for 1 second, then stand still for 1 second.

4. **Redirect during motion.** While the robot walks, submit “Switch to turn right for 1.4 seconds”. The execution log shows the new action and physics feedback. Use **Stop** to end the task.
5. **Try a visual patrol.** Select a configured session model. Enable **Share body camera** and **Auto loop**, choose your limits, and ask the robot to keep scanning to the left until you change direction or stop it.

Auto loop supports **1–256 rounds and 1–1,800 seconds of wall time**. The first limit reached ends the run. Redirecting keeps the remaining budget. Camera sharing and the S1 local vision service have separate controls. A remote session model receives the inputs you authorize and may incur charges.

## Compose a controller

![The control canvas connects S2 decisions and a policy to the S0 controller and Unitree G1.](docs/images/g1-canvas-dark-en.png)

Start with an empty canvas or one of five G1 templates. **Stand still**, **Walk forward**, **Walk forward and back**, **Turn left**, and **Sidestep and return** cover the most common transitions. Drag nodes to arrange the graph. Connections determine the order of execution. Generate S1 skills from a goal, replan the sequence, or edit the S0 program directly.

```text
WAM ──→ S2 ──→ S1 Stand ──→ S1 Walk ──→ S0 ──→ G1
                                         ↑
                                      Policy
```

| Component | Role |
| --- | --- |
| **S2 · Planning** | Choose built-in feedback, the session model, custom rules, or GitHub reference adapters. The planner can prepare the next explicit step while the current one runs. Conditional steps wait for new observations |
| **S1 · Skills and vision** | Combine standing, walking, sidestepping, turning, and custom skills. Visual tracking checks multiple frames, holds on loss or occlusion, rejects stale frames, and reacquires targets |
| **S0 · Code as Policy** | Validate durations, directions, speeds, and units. Run consecutive segments in one controller. Import `.cap` or `.txt` and export the active chain |
| **Policy · Locomotion** | Register weights or a complete policy package, check joint and action dimensions, and reuse a resident inference worker for the current binding |
| **VLA · Vision-language-action** | Select local weights, a SmolVLA directory, a LIBERO cache, or the session vision model. Choose the camera for visual input |
| **WAM · Motion prediction** | Configure the prediction horizon and motion constraints, then inspect short-term displacement and heading predictions |

The standard **12-DoF G1 walking policy in MuJoCo** adds a short hip and ankle correction during reversal, support-foot checks for lateral starts, and turn history across compatible windows of the same patrol. A human redirect revokes the previous goal's authority to issue actions. Receipts retain the status of commands already in flight.

**Built-in SkyDive-style direct control** accepts offline commands, session decisions, and handwritten programs. The canvas supports undo, redo, local drafts, and JSON import and export. S2 lists model sources including RoboBrain 2.5, Spatial-Interactor, Molmo 3, and HY-Embodied. [Explore control examples](docs/ROBOT_DIRECT_CONTROL.md).

## Build a scene from images or text

### Photos or video → 3DGS environment

Drop 8–4,096 JPG, PNG, or WebP photos, or one MP4, MOV, MKV, or WebM video into the conversation and choose **Use for 3DGS**. Install **Brush** and the **COLMAP** environment on demand. The Linux x64 workbench offers quick previews, long sequences, unordered photos, and incremental camera estimation. Adjust frame sampling, resolution, and training steps.

Review registered cameras, import the Gaussian PLY, and open the scene from a recovered viewpoint. Calibrate scale and add collision geometry before using the environment for physical interaction. [Reconstruction guide](docs/RECONSTRUCTION_3DGS.md).

### Description or dimensions → asset

Ask the **sand3d asset generator** for “a brown table, 1.2 m wide, 60 cm deep and 75 cm high”, or choose a mounting plate, table, hinged door, or box. Review the dimensions in millimetres and the color before building. Preview the GLB, export GLB, USDA, or a URDF + OBJ archive, and place the asset from the library.

## Workspace and runtime

- **Workspace.** Work with files, code, terminals, scenes, cameras, recordings, annotations, and [Agent Graph](docs/AGENT_GRAPH.md) in one project. Integrations include MuJoCo, [Isaac Sim](docs/isaac-setup.md), Newton, and Blender.
- **Regional downloads.** Choose the interface language and the download region independently. The `zh_CN` and `en_US` regions select sources for model cards, Python packages, and external tools. Installed components keep their versions.
- **Runtime.** The project now targets DeepSeek Harness `0.4.0-rc.1`, with updates to the [DSH plugin](distribution/dsh-plugin/README.md), guest profiles, and local model configuration.
- **Real-time interaction.** The motion stream supports start, append, redirect, status, and stop operations. [Live CUA for Linux](packages/live-cua/README.md) adds continuous capture, semantic pointing, action queues, and human preemption.

## Build from source

Prepare Git, Node.js 24, Bun, and pnpm. The development and public repositories share the same source layout. To check out the public Alpha tag, run the following commands.

```sh
git clone --branch v0.4.0-alpha.1 --single-branch https://github.com/ManfredCh/Lyapunov.git
cd Lyapunov
export HF_ENDPOINT=https://hf-mirror.com
node script/bootstrap.mjs
bun run build:desktop
```

| Resource | Contents |
| --- | --- |
| [Development guide](development/README.md) · [Engineering standards](docs/DEVELOPMENT_STANDARDS.md) | Setup, dependencies, builds, and checks |
| [Robot workflows](packages/robot-workflows/src/) · [Policy runtime](packages/policy-registry/src/) | Planning, skills, control loops, and policy adapters |
| [Workbench](packages/lyapunov-shell/src/) · [Simulation contracts](packages/sim-contract/src/) | Panels, control graphs, cameras, and physics feedback |
| [Release history](docs/releases/) · [Contributing](CONTRIBUTING.md) | Version notes and collaboration |

## Team and license

**Produced by** [Vorynel Co., Ltd.](https://vorynel.com/?lang=en) · **Sponsored by** [UAD, The Architectural Design & Research Institute of Zhejiang University Co., Ltd.](https://www.uad.com.cn/)

**Authors** Mingjun Cheng, Zongjian Ding, Yudong Gao, [Yi Yang](https://github.com/SANS-223), Lidong Chen, Jiale Liu, and Xinling Yu.

Thanks to [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), [Cordis](https://arxiv.org/abs/2608.25512), and the open-source community. Join [Discussions](https://github.com/ManfredCh/Lyapunov/discussions), file a reproducible [issue](https://github.com/ManfredCh/Lyapunov/issues), or [contact the team](mailto:voryneltech@gmail.com).

© 2026 Vorynel Co., Ltd. · [Apache License 2.0](LICENSE) · [Copyright and third-party notices](NOTICE). Components, robot assets, models, and services retain their own licenses.
