# Lyapunov

[English](README.md) | [简体中文](README.zh-CN.md)

<p align="center">
  <img src="packages/desktop/icons/lyapunov.png" width="72" height="72" alt="Lyapunov application icon" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg?style=flat" alt="License: Apache-2.0" /></a>
  <a href="https://github.com/ManfredCh/Lyapunov/releases"><img src="https://img.shields.io/github/v/release/ManfredCh/Lyapunov?include_prereleases&amp;style=flat&amp;label=release" alt="Release" /></a>
  <a href="README.zh-CN.md"><img src="https://img.shields.io/badge/Language-English%20%7C%20Chinese-blue.svg?style=flat" alt="Language: English | Chinese" /></a>
</p>

<p align="center">
  To see a World in a Grain of Sand<br />
  — William Blake, <a href="https://poets.org/poem/auguries-innocence"><em>Auguries of Innocence</em></a>
</p>

**Linux x64 · macOS Apple Silicon · Windows/WSL2** · **Apache-2.0**

| Publication metadata | Value |
| --- | --- |
| Author team | Mingjun Cheng; Zongjian Ding; Yudong Gao; [Yi Yang](https://github.com/SANS-223); Lidong Chen; Jiale Liu; Xinling Yu |
| Produced by | [Vorynel Co., Ltd.](https://vorynel.com/?lang=en) |
| Sponsored by | [UAD (The Architectural Design & Research Institute of Zhejiang University Co., Ltd.)](https://www.uad.com.cn/) |
| Copyright | © 2026 Vorynel Co., Ltd. |
| Project license | [Apache License 2.0](LICENSE) · [Retained notices](NOTICE) |
| Source repository | [ManfredCh/Lyapunov](https://github.com/ManfredCh/Lyapunov) |

We thank [UAD — The Architectural Design & Research Institute of Zhejiang University Co., Ltd.](https://www.uad.com.cn/) for the support that made the development of Lyapunov possible.

Lyapunov is an **LLM-first, 3D-native robotics and agent desktop framework**, produced by **Vorynel Co., Ltd.** For robotics developers, simulation/research teams and 3D creators, it brings scene construction, robot preparation, controlled simulation and camera data into one workspace. Chat, code, files, the 3D viewer, and physics share one desktop workspace.

Lyapunov builds on [DSH](https://github.com/deepseek-ai/deepseek-harness)'s “everything-is-a-plugin” architecture and uses Cordis's composition mechanism to integrate tools and capabilities. We thank the authors and contributors of DSH and Cordis; the Cordis design is described in [A Programming Paradigm for Spatiotemporal Composability](https://arxiv.org/abs/2608.25512).

**Linux installation:** The [installation page](https://vorynel.com/lyapunov/) and its release manifest are the authority for release identifiers, downloads, and system requirements. This repository contains the product source; the [release notes](docs/releases) describe product changes and their verified scope.

[What's new in 0.3.0](#whats-new-in-030) · [Install](#install-on-linux) · [First run](#first-run) · [Robots and cameras](#robots-and-cameras) · [Full manual (Chinese)](https://vorynel.com/lyapunov/manual.html) · [Installation guide](https://vorynel.com/lyapunov/guide.html) · [Release notes](docs/releases)

<!-- Workbench screenshot placeholder: add the correct image here when available. -->

**Recommended workflow:** ask the agent to use native product tools, or use workbench controls for scene, robot and simulation operations.

## What's new in 0.3.0

Lyapunov `0.3.0` is a major core and architecture release built on official DeepSeek Harness `dsh-v0.3.0-rc.2` (`3c8592f5`):

- **DSH `0.3.0-rc.2` core upgrade:** Migrated the entire workspace stack across `0.2.0-rc.2` → `0.2.2-rc.5` → `0.3.0-rc.1` → `0.3.0-rc.2` with React 19.3, the new `ui-sidebar-right` dockable workbench, adaptive `directory-picker-auto`, plugin manager, and updated `dsh-session-store` / `dsh-session-data` contracts. Streamlined the repository by removing 34,600+ lines of obsolete 0.2.x transitional patches and manifests, retaining a single signed product patch and integrity manifest for `dsh-v0.3.0-rc.2`.
- **Official DSH plugin bundle (`@lyapunov/dsh-plugin@0.3.0`):** Added [`distribution/dsh-plugin/`](distribution/dsh-plugin/README.md) to package Lyapunov's 3D viewer, Scene Kit, MuJoCo physics, recording, Agent Graph orchestration, offline GLB-to-USD conversion, bundled crowd assets, and skills as a standard DSH bundle installable directly into unmodified official DSH Web profiles (`dsh plugin add`), with isolated storage under `$DSH_HOME/lyapunov`. Standalone desktop and Web modes remain intact.
- **Built-in native Computer Use:** On macOS and Windows, Lyapunov now reuses DSH `0.3.0-rc.2`'s built-in `ui-cua` (`@deepseek-ai/dsh-web-app/cua.patch.yml` with `cua-macos` / `cua-windows` and `cua_run_code`), configurable under **Plugins → Built-in plugin settings → Computer use** (or overridden via `LYAPUNOV_COMPUTER_USE=1/0`) without mounting conflicting experimental drivers. On Linux, the pinned `computer-use-linux` MCP runtime is upgraded to `v0.7.72` (21 tools including `run_batch`, `get_tree_page`, `reset_portal_session`, mixed-DPI capture, and direct `grim -T`), with explicit `LYAPUNOV_COMPUTER_USE=1` support.
- **Browser, workspace, and UI fixes:** Fixed a WebSocket mux config-proxy failure in `dsh-api-gateway/client`, restored standalone Web workspace directory-picker slots without colliding with plugin mode, compacted Files tab header actions to fit the 38 px toolbar without overlapping file rows, aligned fullscreen right tool-rail stacking (`z-index`), and improved 3D viewport Orbit/Roam HUD contrast across light and dark themes.
- **Verified scope and limits:** Clean `ubuntu-latest` GitHub Actions CI passes `Bootstrap` (8/8 artifact gates), dual `tsc --noEmit` checks (0 errors), offline behavior tests (`429/429 PASS`, 74 GPU/external-tool suites excluded), and the asset layout gate (`53/53 PASS`). Local verification covered X11 desktop walkthroughs with MuJoCo 3.13.0, `computer-use-linux` `v0.7.72` MCP (21 tools), and `@lyapunov/dsh-plugin` standard and `--graph` smokes. Native macOS/Windows CUA on physical hardware and `0.3.0` offline binary desktop installers are not yet verified or published.

## Release channels

- **[Lyapunov 0.3.0 release notes](docs/releases/0.3.0.md)** · Major source and plugin release: DSH `0.3.0-rc.2` core upgrade, official [`@lyapunov/dsh-plugin`](distribution/dsh-plugin/README.md) bundle, built-in native Computer Use, and browser/UI fixes.
- **[Lyapunov 0.2.7 release notes](docs/releases/0.2.7.md)** · Linux x64, Windows WSL2, and macOS Apple Silicon binary release with paired robotics evaluation, wrist-camera correction, `robotics-composition`, and optional SOMA motion in-betweening.
- **[Downloads and installation](https://vorynel.com/lyapunov/)** · Official website with current platform archives, release manifests, and install commands.
- **Previous release — [0.2.3](docs/releases/0.2.3.md):** first Apple Silicon release, with crowd, exit/recovery and platform compatibility updates.
- **[0.2.2](docs/releases/0.2.2.md):** historical release with people/crowds, first-class USD/SimReady assets and NVIDIA rendering.
  - **People and crowds:** 12 bundled Rocketbox characters, a default 20-person crowd in four appearances, routes with obstacle stops and optional fixed-plane navigation.
  - **Two ways to control them:** the new **Crowd** panel on the right tool rail (start/stop per group or everyone, back-and-forth / square-loop / stand presets) and natural-language requests to the agent.
  - **USD and SimReady:** USD files are first-class assets with layers, materials and physics preserved; pinned SimReady packages import with license and file verification through the Hugging Face mirror.
  - **NVIDIA on Linux:** `./lyapunov desktop --nvidia-rendering`, and optional CUDA human motion via `install-provider mujoco --human-cuda`.
- **Previous release — [0.2.1](docs/releases/0.2.1.md):** retained with its version directory, tag, release notes and assets.
- **Previous preview — [0.2.0 Alpha 1](docs/releases/0.2.0-alpha.1.md):** retained with its version directory, tag, release notes and assets.
- **Previous RC — [0.1.0 RC](docs/releases/0.1.0-rc.md):** retained with its version directory, tag, release notes and assets.

Use the versioned release identifier with `--version` to install a previous release explicitly.

## Install on Linux

From a regular terminal in your graphical desktop session. On Linux and WSL2, the default command reads the current release manifest.

```sh
curl -fsSL https://vorynel.com/lyapunov/install.sh | sh
```

**Direct downloads**

- Linux x64 / WSL2 · [Current download & requirements](https://vorynel.com/lyapunov/#install) · [JSON manifest](https://vorynel.com/lyapunov/releases/latest/linux-x64.json)
- macOS Apple Silicon · [Current download & requirements](https://vorynel.com/lyapunov/#install) · [JSON manifest](https://vorynel.com/lyapunov/releases/latest/darwin-arm64.json) (keep the extracted portable directory intact).

After installation succeeds and reports ready, start Lyapunov separately:

```sh
"$HOME/.local/bin/lyapunov"
```

The default installation prepares **MuJoCo and its Python runtime**, verifies native physics, and creates a per-user launcher and desktop entry. You can optionally install **Isaac Sim or Newton** as needed; they are not prepared by the default installation. See [Physics engines and optional runtimes](#physics-engines-and-optional-runtimes). For an existing Isaac installation, see [Installing and selecting Isaac](docs/isaac-setup.en.md). Node.js, Electron, and the pinned DSH runtime are included in the main archive; the default installation downloads MuJoCo and Python into a dedicated environment inside that version. The default installer and packaged launcher do not depend on Node, DSH, or Python from PATH, or on a developer’s source checkout. User sessions and credentials use the product data directory across upgrades. You do not need a system Node.js, DSH, Python, pip, Conda, Bun, or a model key to install it.

The installer keeps versions under `~/.local/share/lyapunov/versions/`, switches the `current` link only after its checks pass, and leaves older versions and user data in place. If `~/.local/bin` is on your `PATH`, you can launch with `lyapunov`; otherwise use the absolute command above. See the [installation page](https://vorynel.com/lyapunov/) for download sizes and published release identifiers.

To read the script first, or choose a published version:

```sh
curl -fsSL https://vorynel.com/lyapunov/install.sh -o lyapunov-install.sh
less lyapunov-install.sh
sh lyapunov-install.sh --help
sh lyapunov-install.sh
```

`--version RELEASE_ID` selects a published release. `--prefix /absolute/install/path` and `--bin-dir /absolute/bin/path` customize its location. Spaces in the install prefix are supported; a prefix containing a single quote (`'`) is rejected for the default MuJoCo runtime. Manual archives, checksums, updates, rollback, and removal are covered in the [installation guide](https://vorynel.com/lyapunov/guide.html).

## Desktop input compatibility

Normal keyboard input and GUI operations have been verified on the local X11 desktop. In the tested Ubuntu 26.04 QEMU/KVM Wayland session, native screenshots, accessibility trees and semantic interaction worked, but the RemoteDesktop Start authorization response could time out after 120 seconds; the actual Return key did not pass verification. For desktop automation that needs reliable keyboard input, prefer an X11 session. This is a known compatibility limitation of the tested Wayland path, not a claim that all Wayland interaction is unsupported.

## First run

Peiri is the language model name used for conversation and tool orchestration. Pontryagin is the backend world model name. MCP integrations provide tools.

1. Open Lyapunov. The welcome page lets you choose a language and theme.
2. Choose **Sign in**, complete website authorization in your browser, and return to the same application window. The workspace opens after the account is verified. To use the website's model service, first register an account and top up Credits. Signed-in model calls use **Peiri** and the account's central Credits.
3. To work locally, choose **Try as guest**. Guest opens an independent local workspace without connecting to product servers, including the product account or billing backend. Files, scene editing, the viewer, and locally installed tools remain available. Guest starts with **no default model**; configure your own provider explicitly in model settings to use an agent. Guest does not use Peiri, product billing, or central Credits.
4. Create or open a project, then add assets from your files or the local resource library. Guest projects remain separate from signed-in projects; export a guest project and explicitly import it after sign-in when you want to move it.

For the complete install → guest/sign-in → scene → robot → camera → RGB-D → recording → export → result-check workflow, with the actual Camera/Capture/Recording labels, defaults, frames and failure handling, read the [Chinese full manual](https://vorynel.com/lyapunov/manual.html).

The account page and settings expose the actual connection, model, and engine state. Provider credentials belong to the provider you configure; the application does not supply credentials for external services, which retain their own usage and billing terms.

## Work in one place

| Task | Workspace tools |
| --- | --- |
| Build a scene | Import GLB, supported Gaussian representations and native robot documents; use the conversion/preview routes below for other inputs. Select, transform, save and reopen Scene entities. |
| Work with code | Browse and edit files, search, inspect Git changes, and use the terminal alongside the agent. |
| Prepare simulation | Review the selected engine, robot controls, model dependencies, placement, and collision geometry before initialization. |
| Control a robot | Execute supported joint, gripper, vehicle, lift, gait, or body-wrench controls; stop execution and inspect actual world feedback. |
| Observe and collect | Use scene cameras, named engine cameras, RGB-D capture, calibration, annotations, recording, and dataset export where the selected engine supports them. |
| Add external tools | Configure Blender, optional physics engines, policy runtimes, reconstruction, or generation tools as needed. Their own software, models, licenses, and service access still apply. |

## Robots and cameras

Use the same preparation sequence across robot families: **prepare → initialize → ready → explicitly execute**. Select the robot and engine, inspect the available controls and dependencies, place the robot and environment, initialize physics, then run a bounded action and inspect the result. A model can be visible before its physics world is ready. Humanoids, quadrupeds, arms, vehicles, hands, and drones use different control mappings; importing G1 does not automatically stand it up or establish every whole-body behavior.

Prepare the world while it is paused, then explicitly start an action. A pretrained policy requires preparation and matching to the robot before explicit execution. A geometric gait command is separate from getting up and does not establish stable walking.

A visual asset and its collision geometry have separate roles. Add or prepare collision geometry appropriate to the scene before expecting physical contact. For a reconstructed room, use geometry aligned with the room rather than treating the entire room as a solid box. Check the actual world response after scene edits are applied.

In the camera panel, use **Enter camera** or **Enter and follow camera** for a scene camera. **Saved views** enter an existing named view. **Return to main view** restores the main view; `Esc` also leaves a locked camera view. These viewer views and the engine's sensor captures have separate controls.

For free navigation, choose the viewer's first-person mode and click the canvas: `W`/`A`/`S`/`D` move horizontally, `Q`/`E` move down/up, `Shift` increases speed, and the right mouse button looks around. When the canvas loses focus, movement stops; `Esc` returns to orbit mode. These keys navigate the camera. Robot execution uses the robot controls or explicit agent actions.

The [capability matrix](docs/CAPABILITY_MATRIX.md) and [camera guide](docs/SCENE_CAMERA_PIPELINE.md) describe engine-specific support and its recorded evidence.

## Build environments and objects

### Environment methods

- **World scene generation:** ask the agent in a single sentence to generate a world scene as a 3DGS environment using a world model, and to help prepare GLB collision geometry aligned with it. Current server compute is limited, so availability windows and generation volume are limited; speed and capacity will be evaluated according to demand.
- **Geometry and scripts:** construct measured floors, walls, openings and assemblies with Blender or parameterized scripts; retain editable sources and derived assets.
- **Imported environments and Gaussian representations:** inspect scale, axes, orientation and dependencies. A Gaussian visual scene needs separately aligned physical geometry for contact.
- **Photo, multi-view or drawing reconstruction:** an optional external-method route requiring its own tools, data and output checks. External service connectivity and reconstruction results require separate verification.
- **Editing and physical derivation:** edits create Scene revisions; prepare static/environment collision geometry, apply it to the current world, and inspect the actual result. Finite surface thickness and budgets can affect narrow openings.

### Object methods

Use Blender for controlled geometry/materials and GLB export, parameterized scripts for repeatable geometry, or reuse a source asset. Configured service-assisted modeling is an optional method; verify its real connection, licensing and result before use. No particular generation model or supplier is a default modeling requirement or a signed success claim here.

## Input formats and routes

Choose an input route, not just a filename extension. Visual registration, preview, conversion, native engine import and compatible policy execution are separate stages.

| Route | Input | Handling and limits |
| --- | --- | --- |
| Direct scene mesh | .glb | Register a mesh with its buffer/texture closure; verify physics separately. |
| Acquire/assemble to GLB | .gltf + .bin + textures | Local import acquires and assembles a self-contained GLB, then mounts it. The raw Scene parser does not directly read .gltf; workspace preview is also available. |
| Native robot document | .xml / .mjcf | A valid robot/MuJoCo document with include, mesh and texture closure; engine and control readiness remain separate. |
| Native robot document | .urdf | Register the description and dependencies; verify visual, engine and actuator compatibility. |
| Gaussian scene representation | .ply with Gaussian properties | Gaussian/splat input identified by header/properties; it does not provide collision automatically. |
| Preview/explicit conversion | .ply mesh or XYZ data | Content-specific workspace handling; no general ordinary-PLY mesh/XYZ direct-import promise. |
| Scene splat input with decoder conditions | .spz / .splat / .sog / .rad / .ksplat | Register a splat representation; content checks and an appropriate decoder still apply. |
| Blender conversion | .obj + .mtl/textures | Keep source/material dependencies, convert to GLB, then mount. File preview does not prove physics compatibility. |
| Blender conversion | .fbx | Validate actual source/header and textures, convert to GLB; report missing materials. |
| Source project/Blender conversion | .blend | Preserve the project; inspect external textures/linked libraries and export GLB. |
| Source/conversion or conditional native engine | .usd / .usda / .usdc | Source registration and Blender conversion/preview; native Isaac use requires its SDK/SBL and actual native support. |
| File preview/Blender conversion | .usdz | Workspace conversion preview/export; outside the direct Scene source-registration list. |
| File preview/convert before Scene use | .stl / .dae / .3mf / .vtk | Workspace preview; STL may also be a robot dependency, which does not make all standalone formats direct Scene inputs. |
| Export from authoring application | .max | Export FBX with materials or GLB from 3ds Max; renaming the extension is not conversion. |
| Environment lighting source | .hdr / .exr | Use through the environment/lighting path, not as ordinary body geometry. |
| Reference image/attachment | PNG / JPEG and other images | Reference for inspection/reconstruction; separate measured dimensions from inferred content. |
| Drawing inspection/external conversion | .dxf / .dwg / .pdf | DXF parsing; DWG needs an explicit converter; vector/scanned PDF paths differ. A drawing without scale is not a measured model. |
| Policy bundle preparation/matching | .pt / .pth / .jit / .torchscript / .onnx / .safetensors / bundle.json | Unknown weights receive format preflight only, not a verified execution graph. Require dependency/adapter, joint, observation, rate and engine matching before explicit execution. |
| Project open/portable package | scene.json / .scene-package.json / portable project directory | Use the project contract and complete resource closure; arbitrary ZIP files are not guaranteed projects. |

## Robot sources, compatibility and bounded control

Prefer native MJCF/URDF where supported. Keep includes, meshes, textures and actuator definitions together; match axes, units, joint order/limits, actuator mapping, dt/control rate, observation semantics and the chosen engine. Downloads, PREPARED and MATCHED are preparation facts. Execute a requested, bounded action only after readiness, then inspect state and stop confirmation.

Multiple robots can share a Scene/world and a bounded batch action. Read each robot's result under the same world/generation; shared timing and one batch request do not establish arbitrary heterogeneous cooperation or fleet-task completion.

MuJoCo position servos can accept position references directly. A source torque motor needs explicitly declared controller gains (`jointKp`/`jointKd`, or scalar `kp`/`kd`) or a compatible policy before accepting a position target; the worker does not invent gains or drive readings. Keep the world paused until the selected control path is ready.

A fixed base attached to another entity uses the target body's native parent-child assembly and local installation pose. Invalid, self-referencing and cyclic targets are rejected. Explicit world or body anchors remain unchanged; automatic support-plane adjustment applies only to an unanchored source-fixed default installation and reports its measured correction.

## Cameras, annotations and editable feedback

A **world-fixed camera** uses a world pose. A **body/parent-mounted camera** uses a local installation pose and follows the actual parent body. Use **Save current view installation** to persist the current camera installation and **Restore installation baseline** to restore it. **Enter camera / Enter and follow camera** and **Return to main view** control the camera view; saved Viewer views do not replace native calibration.

MuJoCo and Isaac provide named-camera list/adjust; sensor capture requires the real rendering backend, and Isaac RGB-D needs actual RTX. Newton supports RGB and axial meter-depth capture for both native named cameras and Scene-mounted cameras; temporary camera adjustment, pixel annotation and camera dataset export are not yet supported. For RGB-D, inspect camera name, resolution, K, worldFromCamera, meter depth, captureId and frame/Scene/world provenance. A camera seeing the environment does not by itself establish aligned collision geometry.

Add an annotation to the current entity/view or a registered capture, edit its position/text, save it and reopen it. Project a pixel into 3D only with real depth and calibration. Send annotated observations to the agent as a reference; requested geometry changes use native Scene edits and revision checks. Annotation edits themselves do not silently change geometry or physics. Export actual captures, annotations and datasets with their references.

## Four starting workflows

These are instructions and readback criteria, not claims that the final package has run every example. For natural-language requests, sign in or configure your own provider in Guest; manual workbench controls remain available.

| Workflow | Start with | Check before calling it complete |
| --- | --- | --- |
| Ground and box in MuJoCo | Static ground, dynamic box, ready managed SDK | Actual engine/world/revision, bounded steps and real position/contact readback. |
| Panda joint/TCP inspection | Native model and complete dependencies | Controlled joint/limit/state, stop confirmation and actual TCP information; an IK plan and execution are separate. |
| Camera and annotation capture | Synced scene, supported camera and renderer | Same-frame RGB-D/K/depth identity, editable saved annotation and real export references. |
| Indoor collision alignment | Indoor visual asset and aligned static geometry | Actual wall contact and empty-space control, voxel pitch/budget and scene-specific clearance. |

Read the [step-by-step quickstart](docs/QUICKSTART.md) ([Chinese](docs/QUICKSTART.zh-CN.md)) for inputs, action order, example requests and output checks.

## Physics engines and optional runtimes

The standard installation prepares MuJoCo. Engine selection is visible in settings: explicit choices take priority; automatic selection may choose Isaac when its SDK, accepted license, and required accelerator are available, otherwise it selects MuJoCo. Changes take effect at the next workspace start.

Isaac Sim, Newton, policy runtimes, and official benchmark suites are separate downloads:

```sh
"$HOME/.local/bin/lyapunov" doctor mujoco
"$HOME/.local/bin/lyapunov" install-provider newton
"$HOME/.local/bin/lyapunov" install-provider policy-cpu
```

For Isaac, read the [NVIDIA Omniverse license](https://docs.omniverse.nvidia.com/platform/latest/common/NVIDIA_Omniverse_License_Agreement.html) before explicitly accepting it:

```sh
"$HOME/.local/bin/lyapunov" install-provider isaac --accept-omniverse-eula
```

An installed SDK, a ready physics world, and a successful robot task are different results. Newton consumes supported Scene collision derived from ordinary GLB assets alongside native MJCF/URDF sources; static OBJ retains triangle surfaces, dynamic OBJ uses prepared convex parts, and physics changes are synchronized to the current world. Real contact, penetration, named cameras and verifiable source position-PD actions are exposed per Provider capability; general topology and collisionPatches remain unsupported. Source-fixed joint chains use the native fixed representation and are initialized from FK; task stability of articulated robots requires per-model acceptance, and when a source forcerange cannot be executed by XPBD the product warns and rejects the affected position actions. Optional models and policy weights are fetched only when selected. Hugging Face Hub uses `https://hf-mirror.com`; missing mirrored files, revisions, permissions, or failed checksum verification are reported as blocked.

## Update and troubleshoot

Quit Lyapunov and rerun the same installer to update. Each published release has its own directory; `previous` records the former `current` version. User data lives outside the installation directory, in Electron's platform user-data directory by default, or at the explicitly configured `LYAPUNOV_DESKTOP_DATA_DIR`. Export important projects or copy that data directory while the application is closed before changing versions. Switching application versions does not restore a previous data layout; rollback details and uninstall commands are in the [installation guide](https://vorynel.com/lyapunov/guide.html).

Start with the actual diagnostic output:

```sh
"$HOME/.local/bin/lyapunov" --version
"$HOME/.local/bin/lyapunov" doctor mujoco
```

The same installer prepares missing desktop libraries on supported Ubuntu/Debian systems and configures this version's Chromium sandbox when needed. It requests normal system authorization through the terminal and continues automatically after authorization; no separate setup command is needed. If a desktop/sandbox check remains blocked, it prints the exact installed version path and remedy, retains the verified files, and leaves that version inactive. `CONTEXT_ONLY` means that the current terminal's security context could not establish desktop readiness; repeat the check in a regular desktop terminal. `PROVIDER_UNAVAILABLE` names a missing or incompatible SDK; inspect the selected engine and any saved external Python path. The [installation guide](https://vorynel.com/lyapunov/guide.html) includes log locations and further recovery steps.

## TODO

- [ ] Native macOS (Apple Silicon/x64).
- [ ] WeChat mini-program / mobile: authenticated remote tasks, cameras, and stop controls.
- [ ] Genesis.
- [ ] VR/XR input and coordinates.
- [ ] DSH companion upgrades (pinned upstream revision).

## Windows: run inside WSL2

Windows users run Lyapunov's Linux package inside WSL2 (Ubuntu 24.04 or newer) and use WSLg for the desktop window. [Microsoft's GUI-app prerequisites](https://learn.microsoft.com/en-us/windows/wsl/tutorials/gui-apps) specify Windows 10 build 19044+ or Windows 11, WSL2/WSLg and an appropriate GPU driver. In administrator PowerShell:

```powershell
wsl --install
wsl --update
```

Complete the distribution setup, then run the Linux installation steps above in the WSL2 Ubuntu terminal:

```sh
curl -fsSL https://vorynel.com/lyapunov/install.sh | sh
"$HOME/.local/bin/lyapunov"
```

Keep the checkout and install prefix on the WSL ext4 filesystem (for example under `~`), not under `/mnt/c`. NVIDIA GPU access in WSL2 comes from the Windows NVIDIA driver; do not install a Linux GPU driver inside WSL.

Tested on one machine (Windows 11, WSL2 kernel 6.6.87.2, Ubuntu 24.04, RTX 5070 Laptop, release 0.2.2-20261030, 2026-11-01/02); other machines are untested:

- Installer, `doctor`, desktop under WSLg, formal-account login and MuJoCo `sim_open`: passed. An Agent task (mount Franka Panda, add a 5 cm cube, run 1 s of MuJoCo) completed with engine readback of the cube at rest on the ground.
- Newton 1.6.0: world opens on the CPU path (`gpuAvailable:false`; no CUDA path verified).
- Isaac Sim 6.0.1.0: installs, passes the dependency preflight, and opens a real world under WSL2 on the default `physicsDevice=cuda:0` path (verified: `sim_open` receipt, GPU-only capability fields `deformable`/`fluid` true, and an Agent task that mounted Franka Panda, dropped a 5 cm cube and ran 500 steps of 0.002 s with the cube read back at rest on the ground, z=0.025). From 0.2.3, the adapter's pre-spawn GPU gate also accepts WSL2's `/dev/dxg` plus the `/usr/lib/wsl/lib` CUDA libraries, which the sandboxed worker gets via an extra read-only bind; without that the gate threw `ISAAC_GPU_DEVICE_UNAVAILABLE` (public P422) because WSL2 has no `/dev/nvidia*` nodes. `rendering:rtx` and RTX-dependent features remain unverified under WSLg.
- 3D view: 0.2.3 enables WebGL under WSL by ignoring Chromium's GPU blocklist; not yet re-verified on WSL. Physics and Agent work without it.

WSL2 prerequisites and caveats:

- Install `bubblewrap` (`sudo apt install bubblewrap`). A minimal WSL Ubuntu does not ship it; without a sandbox runner `sim_open` fails with public error P422 and `doctor` reports `SANDBOX_RUNNER_UNAVAILABLE`. A user-level `bwrap` on `PATH` also works.
- Behind an HTTP(S) proxy, Node's `fetch` ignores `HTTPS_PROXY`; from 0.2.3, the launcher sets `NODE_USE_ENV_PROXY=1` when a proxy variable exists.
- WSL has no browser: from 0.2.3, the desktop opens the login page on the Windows host through `powershell.exe`.
- Keep a WSL session open while using the desktop; WSL stops idle distros and kills background processes. Put the WSL virtual disk (`ext4.vhdx`) on a drive with space (`wsl --manage <distro> --move <dir>`); filling `C:` mid-install corrupts the install.

The native Windows port is archived; its last state is preserved in the LyapunovWin repository at tag `archive/windows-native-20261030`. It is not part of this Dev repository and is no longer maintained.

## Built on an upstream ecosystem

Lyapunov integrates an LLM/3D-first product workspace and its scene, tool, simulation and observation flows. Thank you to [DSH](https://github.com/deepseek-ai/deepseek-harness) and Cordis; [MuJoCo](https://github.com/google-deepmind/mujoco); NVIDIA [Isaac Sim](https://developer.nvidia.com/isaac/sim) and [IsaacLab](https://github.com/isaac-sim/IsaacLab); Three.js, Electron, Node.js, React and Blender; and robot vendors, official model libraries and their contributors. Their simulator, rendering and control-model work remains credited to its respective authors and licenses.

## Help improve Lyapunov

Share ideas in [Discussions](https://github.com/ManfredCh/Lyapunov/discussions), report reproducible problems in [Issues](https://github.com/ManfredCh/Lyapunov/issues), and contribute through [Pull requests](https://github.com/ManfredCh/Lyapunov/pulls). For direct support, email [voryneltech@gmail.com](mailto:voryneltech@gmail.com). Include the version, minimal steps and privacy-clean diagnostics/screenshots; keep keys, sessions and private customer content out of reports. See [contribution workflow](CONTRIBUTING.md).

## Develop and contribute

This source repository builds the product on a pinned DSH revision (`dsh-v0.3.0-rc.2`). Development requires Git, Node.js 24.22.3+, Bun 1.4.2, and pnpm 11.28.5; the packaged installation above supplies its own runtime.

```sh
git clone https://github.com/ManfredCh/Lyapunov.git
cd Lyapunov
export HF_ENDPOINT=https://hf-mirror.com
node script/bootstrap.mjs
```

See the [development guide](development/README.md), [standards and checks](docs/DEVELOPMENT_STANDARDS.md), [human crowds](docs/HUMAN_CROWD.md), [SimReady & USD assets](docs/SIMREADY_USD.md), and [`@lyapunov/dsh-plugin`](distribution/dsh-plugin/README.md) for developer account setup, model configuration, the Extension Market, source startup, plugin packaging, and validation. The [release notes](docs/releases) document product changes and their scope. Account and deployment services are maintained separately from this client repository.

The project-owned Lyapunov code is licensed under the [Apache License 2.0](LICENSE), copyright © 2026 Vorynel Co., Ltd. The completed project copyright and license declaration is in [NOTICE](NOTICE); the LICENSE appendix retains Apache's standard example for applying the license. Use, modification and redistribution follow Apache 2.0, without additional monthly-user or revenue thresholds. Existing published archives retain their original bytes and historical license notices; future packages will carry the updated LICENSE and NOTICE. The existing OpenCode MIT copyright and permission notice is retained in NOTICE. Individual packages, bundled DSH/Node/MuJoCo components, robot assets, model weights and external services retain their respective licenses.

## Maintainer release

Once `main` is committed and platform archives are prepared, run `bun run release:publish` to synchronize GitHub, OSS, and the official website; completion requires verified download endpoints and green `main` checks. See [one-command release publishing](docs/RELEASE_PUBLISH.md) for configuration, reruns, and verification.
