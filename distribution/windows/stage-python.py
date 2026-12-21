"""从 Windows x64 CPython 3.12 仿真 venv 离线提取可搬迁的运行时。"""
import argparse
import base64
import hashlib
from importlib.metadata import distribution
from pathlib import Path
import shutil
import sys
import sysconfig


# MuJoCo 及 etils[epath] 的运行依赖。构建工具和同一 venv 内其他包不随产品分发。
DEPENDENCIES = (
    "mujoco", "numpy", "ompl", "absl-py", "etils", "fsspec",
    "glfw", "PyOpenGL", "typing_extensions", "zipp",
)
VERSIONS = {"mujoco": "3.13.0", "numpy": "2.2.6", "ompl": "2.0.1"}


def copy_runtime(source, target):
    for name in ("python.exe", "python312.dll", "python3.dll", "vcruntime140.dll",
                 "vcruntime140_1.dll", "LICENSE.txt"):
        shutil.copyfile(source / name, target / name)

    # 按当前解释器的标准库模块名取文件，不递归复制基础安装的 site-packages。
    (target / "DLLs").mkdir()
    for name in ("libcrypto-3.dll", "libssl-3.dll", "libffi-8.dll", "sqlite3.dll", "zlib1.dll"):
        shutil.copyfile(source / "DLLs" / name, target / "DLLs" / name)
    native = (sys.stdlib_module_names | {"_wmi"}) - {"_tkinter"}
    for module in (source / "DLLs").glob("*.pyd"):
        if module.stem in native:
            shutil.copyfile(module, target / "DLLs" / module.name)

    lib = target / "Lib"
    lib.mkdir()
    excluded = {"ensurepip", "idlelib", "tkinter", "turtledemo", "venv"}
    for module in (source / "Lib").iterdir():
        name = module.name if module.is_dir() else module.stem
        if name not in sys.stdlib_module_names or name in excluded:
            continue
        if module.is_file() and module.suffix == ".py":
            shutil.copyfile(module, lib / module.name)
        elif module.is_dir():
            for path in module.rglob("*.py"):
                relative = path.relative_to(module.parent)
                if {"test", "tests", "__pycache__"}.intersection(relative.parts):
                    continue
                dest = lib / relative
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(path, dest)


def copy_dependency(name, site, target):
    package = distribution(name)
    files = package.files
    if package.locate_file("").resolve() != site or not files:
        raise ValueError(f"{name} 必须来自当前 venv 的 wheel 安装清单")
    if name in VERSIONS and package.version != VERSIONS[name]:
        raise ValueError(f"{name} 需要 {VERSIONS[name]}，实际为 {package.version}")

    licensed = False
    for entry in files:
        # 跳过 venv 外层 Scripts 中带绝对路径的入口、安装来源、测试及缓存。
        if entry.parts[0] == ".." or {"__pycache__", "tests", "testdata"}.intersection(entry.parts):
            continue
        if entry.name.endswith(("_test.py", ".pyc", ".pyi", ".whl")):
            continue
        if entry.parts[0].endswith(".dist-info"):
            if entry.parts[1] == "licenses" or entry.name == "LICENSE.txt":
                licensed = True
            elif entry.name not in {"METADATA", "WHEEL"}:
                continue
        source = entry.locate().resolve()
        if not source.is_relative_to(site) or not entry.hash or entry.hash.mode != "sha256":
            raise ValueError(f"{name} 的文件不在预期清单范围内：{entry}")
        data = source.read_bytes()
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip("=")
        if digest != entry.hash.value:
            raise ValueError(f"{name} 文件与安装清单不符：{entry}")
        dest = target / source.relative_to(site)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
    if not licensed:
        raise ValueError(f"{name} 缺少许可证")
    print(name, package.version)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", type=Path)
    args = parser.parse_args()
    if (sys.implementation.name != "cpython" or sys.version_info[:2] != (3, 12)
            or sysconfig.get_platform() != "win-amd64" or sys.prefix == sys.base_prefix):
        parser.error("请在 Windows x64 CPython 3.12 仿真 venv 中运行")
    root = args.target.resolve()
    if root.is_relative_to(Path(sys.prefix).resolve()) or root.is_relative_to(Path(sys.base_prefix).resolve()):
        parser.error("目标目录不能在源环境内")
    root.mkdir(parents=True, exist_ok=True)
    if any(root.iterdir()):
        parser.error("目标目录必须为空")
    copy_runtime(Path(sys.base_prefix), root)
    site = Path(sys.prefix, "Lib/site-packages").resolve()
    for dependency in DEPENDENCIES:
        copy_dependency(dependency, site, root / "Lib/site-packages")
    print(root / "python.exe")
