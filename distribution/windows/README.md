# Windows x64 工作台与离线预览安装包

本流程覆盖游客桌面、MuJoCo 与 OMPL 规划。开发和构建命令从仓库根目录在 PowerShell 中运行。安装包是未签名的本机测试版，尚未通过正式发行门禁。

## 使用预览安装包

在 Windows 11 x64 上准备 VC++ x64 运行库与支持 zstd 的系统 tar。运行安装程序，选择新的本地 NTFS 目录（默认 `D:\Lyapunov-0.3.0-preview`）。安装器不会覆盖现有目录。安装结束后打开目录里的 `Lyapunov.lnk`，选择游客模式和新建的 `userdata\workspace`，再创建物理工作区。Panda 原件在安装目录的 `materials\robots\franka_panda\franka_emika_panda\panda.xml`。

安装器仅给新建的 `userdata` 及其子目录添加当前用户的 WRITE_OWNER，供 Windows ACL 运行器设置完整性标签。目录联接指向安装内的绝对路径，安装后不要直接搬移。退出桌面后运行 `Uninstall.exe` 卸载，用户工作区和资料保留。重新安装请选择新目录。

安装后可在安装目录开一个独立 PowerShell 窗口，用随包运行时复测。

```powershell
$env:TEMP = $env:TMP = (Resolve-Path 'userdata\tmp').Path
$env:LYAPUNOV_MUJOCO_PYTHON = (Resolve-Path 'runtime\python\python.exe').Path
$env:PYTHONNOUSERSITE = '1'
$env:PYTHONDONTWRITEBYTECODE = '1'
$env:HF_ENDPOINT = 'https://hf-mirror.com'
& .\runtime\node\node.exe --experimental-transform-types script\verify-windows-mujoco.ts --trajectory
```

## 环境与目录

实测使用 Node.js 24.22.3、pnpm 11.28.5、Bun 1.4.2、Git 和 CPython 3.12 x64。使用本地 NTFS 目录。固定补丁依赖文件原始字节，检出应保留 LF。

DSH 的 `windows-acl` 要求当前用户拥有工作区和私有临时目录，并有权设置完整性标签。仅有 Modify 时可能报 `SetNamedSecurityInfoW failed (Win32 5)`。下例创建**新的个人测试目录**，只为当前用户添加子目录继承的 WRITE_OWNER。不要把已有仓库、共享目录或盘符根目录作为授权目标。若已有满足条件的独立目录，可直接使用它，跳过创建和授权。

```powershell
$run = Join-Path D:\Temp ("lyapunov-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $run -ErrorAction Stop | Out-Null
$acl = Get-Acl -LiteralPath $run
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw '目录所有者不匹配' }
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'TakeOwnership','ContainerInherit','None','Allow'))
Set-Acl -LiteralPath $run -AclObject $acl -ErrorAction Stop
```

工作区与临时目录分别创建。下列变量只在当前终端生效。

```powershell
$env:TEMP = $env:TMP = Join-Path $run tmp
$workspace = Join-Path $run workspace
New-Item -ItemType Directory -Path $env:TEMP,$workspace -Force | Out-Null
$env:LYAPUNOV_DESKTOP_DATA_DIR = Join-Path $run desktop
$env:HF_ENDPOINT = 'https://hf-mirror.com'
$env:LYAPUNOV_PNPM_STORE_DIR = Join-Path $run store
$env:PNPM_HOME = Join-Path $run pnpm
$env:BUN_INSTALL_CACHE_DIR = Join-Path $run bun-cache
$env:npm_config_cache = Join-Path $run npm-cache
$env:electron_config_cache = Join-Path $run electron
$env:PIP_CACHE_DIR = Join-Path $run pip
$env:XDG_CACHE_HOME = Join-Path $run cache
node script/bootstrap.mjs
bun run script/build-desktop.ts
```

## 构建本机 OMPL wheel

[PyPI 2.0.1](https://pypi.org/project/ompl/2.0.1/#files) 未提供 Windows wheel。构建脚本用 [OMPL 2.0.1](https://github.com/ompl/ompl/releases/tag/2.0.1) 的 Python 绑定、固定版本的 nanobind 及 robin-map，链接 conda-forge 同版本的 x64 静态库。脚本对七个下载包校验 SHA-256。产物是本机构建的 cp312 wheel，依赖系统的 VC++ x64 运行库。

在 VS 2022 x64 开发者 PowerShell 中准备 MSVC、Windows SDK、支持 zstd 的 Windows tar.exe、CMake 3.24 或更高版本和 Ninja。构建目录必须尚不存在。已有同平台构建产物时，可直接设置 `$wheel` 并执行安装段。

```powershell
py -3.12 -m venv "$run\build-env"
$builder = "$run\build-env\Scripts\python.exe"
& $builder -m pip install wheel==0.48.0
& $builder -I distribution/windows/ompl/build-ompl.py "$run\ompl" --cache "$run\archives"
$wheel = "$run\ompl\ompl-2.0.1-cp312-cp312-win_amd64.whl"
```

## 安装与实测

Windows 验证环境由仿真与规划共用同一解释器。先按仿真模块要求安装 MuJoCo 3.13.0，再离线安装上面的 OMPL wheel。不要在这个环境叠装 `packages/motion-ompl/requirements.txt`，其中固定的 MuJoCo 3.3.7 会与仿真模块冲突。

```powershell
py -3.12 -m venv "$run\sim"
$env:LYAPUNOV_MUJOCO_PYTHON = "$run\sim\Scripts\python.exe"
& $env:LYAPUNOV_MUJOCO_PYTHON -m pip install -r packages/sim-mujoco/requirements.txt numpy==2.2.6
& $env:LYAPUNOV_MUJOCO_PYTHON -m pip install --no-index --no-deps $wheel
& $env:LYAPUNOV_MUJOCO_PYTHON -m pip check
node --test packages/motion-ompl/test/real-provider.test.ts
node --experimental-transform-types script/verify-windows-mujoco.ts --trajectory
node script/desktop.ts --mode formal --engine mujoco -- --guest "--acceptance-output=$run\desktop-check"
```

- 规划用例须实际执行且无跳过。前台和后台均走 `motion_path`，检查直线受阻、可绕行、完全阻断和关节限位。规划成功不代表机械臂执行了轨迹。
- 仿真脚本在独立 DSH 会话中检查 `workspace-write`、`windows-acl` 和 worker 身份，导入仓库中的 Panda，检查 5 cm 动态方块从 0.5 m 落地后的中心高度、速度、地面接触及关闭结果。DSH 将 Windows ACL 的隔离能力标为 partial。
- 加上 `--trajectory` 后另建固定 5 cm 方块场景。先把夹爪开度调到 60 mm，确认关节直线插值的中点撞障碍，再由同一会话的 `motion_path` 规划、`robot_move` 执行。规划模型单侧预留 30 mm，实际方块保持原尺寸。检查逐步监控覆盖完整动作、零接触、九个关节零越限和七轴终点误差不超过 0.02 rad。省略此参数只验证落地。
- 桌面启动后选择上面的 `$workspace`，点击“创建物理工作区”，核对 MuJoCo 状态。通过“导入机器人”选择 `materials/robots/franka_panda/franka_emika_panda/panda.xml`。源码树中的素材与机器人库的供给清单各自独立。诊断目录的 `shell.json` 应有 Host PID、MuJoCo 引擎和启用的沙箱，欢迎页截图不足以证明工作台已加载。
- Windows 场景保存保留文件刷盘和原子更名，目录只检查能否打开，不保证 POSIX 目录 fsync 的断电持久性。

## 从源码生成离线安装包

先完成上述依赖、插件、桌面构建和仿真验证。使用 Node 24.22.3 和其[原始许可证](https://raw.githubusercontent.com/nodejs/node/v24.22.3/LICENSE)，使用 [electron-builder 的 NSIS 3.0.4.1](https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-3.0.4.1/nsis-3.0.4.1.7z)。下例把许可证保存为 `$run\node-license.txt`，将校验后的工具解压到 `$run\nsis`。

```powershell
Invoke-WebRequest 'https://raw.githubusercontent.com/nodejs/node/v24.22.3/LICENSE' -OutFile "$run\node-license.txt"
Invoke-WebRequest 'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-3.0.4.1/nsis-3.0.4.1.7z' -OutFile "$run\nsis.7z"
if ((Get-FileHash "$run\nsis.7z" -Algorithm SHA512).Hash -ne '54A3228B361D98D749396A511B3E2DAE5E250FEF81BD83F68AB017A4C8A585E50FD2973DDE22A5580A0FF38DD596B6A3F181B5F42567D23F9D0A8FE1511CFDF9') { throw 'NSIS 校验失败' }
New-Item -ItemType Directory "$run\nsis" -ErrorAction Stop | Out-Null
tar.exe -xf "$run\nsis.7z" -C "$run\nsis"
if ($LASTEXITCODE) { throw 'NSIS 解包失败' }
node script/package-windows.ts "$run\stage" "$run\node-license.txt"
if ($LASTEXITCODE) { throw '运行文件收集失败' }
node distribution/windows/build-installer.mjs "$run\stage" "$run\nsis\Bin\makensis.exe" "$run\Lyapunov-preview.exe"
if ($LASTEXITCODE) { throw '安装包生成失败' }
```
