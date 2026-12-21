"""Build an offline-installable OMPL wheel in a clean x64 VS developer shell.

Usage: python build-ompl.py <new-build-directory> [--cache <archive-directory>]
Requires CPython 3.12 x64, wheel, Windows bsdtar with zstd, CMake and Ninja.
"""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import sysconfig
import urllib.request


# OMPL 2.0.1 and its pinned submodules. The win-64 package provides the
# matching static library, not Python bindings, despite its py312 build tag.
GITHUB = "https://codeload.github.com"
FORGE = "https://conda.anaconda.org/conda-forge"
ARCHIVES = [
    ("ompl-2.0.1", f"{GITHUB}/ompl/ompl/tar.gz/refs/tags/2.0.1",
     "365f052d5fb4419ed016394ddb26ab83dee6514b90565ad30af044a09b122aef"),
    ("ompl-2.0.1/external/nanobind", f"{GITHUB}/wjakob/nanobind/tar.gz/c5a3a378aa61d104c82ca053cb1e367782cd3618",
     "547a35f193ab88477bccd4c5db2de38a65ab43f2b52499926e18cebc4b43eb74"),
    ("ompl-2.0.1/external/nanobind/ext/robin_map", f"{GITHUB}/Tessil/robin-map/tar.gz/4ec1bf19c6a96125ea22062f38c2cf5b958e448e",
     "4968947bd2e908854481519ec422823af4161a286ff1e16943293b753e80cb3f"),
    ("pkg", f"{FORGE}/win-64/ompl-2.0.1-np2py312h76338b6_0.conda",
     "e00df5d19a516afeed868e0141f682ee817fe921f9c605f861ebdbcfe1012e90"),
    ("eigen5", f"{FORGE}/win-64/eigen-5.0.1-h5112557_0.conda",
     "a99c0cc584abb5bb4f0279ec1566cd63a4f943244b3cfdb0064b94eb37a80104"),
    ("deps", f"{FORGE}/win-64/libboost-1.90.0-h1fe4b00_6.conda",
     "465d02f9c071bee971d320a71d1d7f0be7d672f964f610259e7fbc5aea97690d"),
    ("deps", f"{FORGE}/noarch/libboost-headers-1.90.0-h7428d3b_6.conda",
     "40493ce2c503db9d6b931d7dace9833baa3259e084e2a9769e6e152c80172428"),
]


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def prepare(cache):
    for directory, url, digest in ARCHIVES:
        target = Path(directory)
        target.mkdir(parents=True, exist_ok=True)
        archive = cache / digest
        if not archive.exists():
            print("Downloading", url, flush=True)
            part = archive.with_suffix(".part")
            with urllib.request.urlopen(url, timeout=120) as response, part.open("wb") as out:
                shutil.copyfileobj(response, out)
            if sha256(part) != digest:
                raise RuntimeError(f"SHA-256 mismatch: {url}")
            part.replace(archive)
        elif sha256(archive) != digest:
            raise RuntimeError(f"SHA-256 mismatch: {archive}")
        print("Verified", digest, url, flush=True)
        if url.endswith(".conda"):
            unpacked = Path("archives") / Path(url).stem
            unpacked.mkdir(parents=True)
            subprocess.run(["tar.exe", "-xf", archive, "-C", unpacked], check=True)
            for part in unpacked.glob("*.tar.zst"):
                subprocess.run(["tar.exe", "-xf", part, "-C", target], check=True)
        else:
            subprocess.run(["tar.exe", "-xf", archive, "--strip-components", "1", "-C", target], check=True)


def pack():
    source = Path("ompl-2.0.1")
    package = Path("wheel/ompl")
    metadata = Path("wheel/ompl-2.0.1.dist-info")
    licenses = metadata / "licenses"
    licenses.mkdir(parents=True)
    package.mkdir()
    for module in (source / "py-bindings/ompl").glob("*.py"):
        shutil.copy2(module, package)
    shutil.copy2(source / "scripts/ompl_benchmark_statistics.py", package)
    shutil.copy2("out/_ompl.cp312-win_amd64.pyd", package)
    shutil.copy2("deps/Library/bin/boost_serialization.dll", package)
    notices = {
        "OMPL.txt": source / "LICENSE",
        "nanobind.txt": source / "external/nanobind/LICENSE",
        "robin-map.txt": source / "external/nanobind/ext/robin_map/LICENSE",
        "Eigen-MPL2.txt": "eigen5/info/licenses/COPYING.MPL2",
        "Boost.txt": "deps/info/licenses/LICENSE_1_0.txt",
    }
    for filename, path in notices.items():
        shutil.copy2(path, licenses / filename)
    (metadata / "METADATA").write_text(
        "Metadata-Version: 2.4\nName: ompl\nVersion: 2.0.1\n"
        "Summary: The Open Motion Planning Library (local native Windows build)\n"
        "Requires-Python: >=3.12,<3.13\n"
        "Project-URL: Source, https://github.com/ompl/ompl/tree/2.0.1\n"
        + "".join(f"License-File: {filename}\n" for filename in notices), encoding="ascii")
    (metadata / "WHEEL").write_text(
        "Wheel-Version: 1.0\nGenerator: local-msvc\nRoot-Is-Purelib: false\n"
        "Tag: cp312-cp312-win_amd64\n", encoding="ascii")
    (metadata / "entry_points.txt").write_text(
        "[console_scripts]\nompl_benchmark_statistics = ompl.ompl_benchmark_statistics:main\n",
        encoding="ascii")
    subprocess.run([sys.executable, "-I", "-m", "wheel", "pack", "wheel"], check=True)
    wheel = Path("ompl-2.0.1-cp312-cp312-win_amd64.whl")
    print(sha256(wheel), wheel.resolve())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--cache", type=Path)
    args = parser.parse_args()
    if (sys.implementation.name != "cpython" or sys.version_info[:2] != (3, 12)
            or sysconfig.get_platform() != "win-amd64"):
        parser.error("Use Windows CPython 3.12 x64.")
    work = args.directory.resolve()
    cache = args.cache.resolve() if args.cache else work / "downloads"
    work.mkdir(parents=True, exist_ok=False)
    cache.mkdir(parents=True, exist_ok=True)
    shutil.copy2(Path(__file__).with_name("CMakeLists.txt"), work)
    os.chdir(work)
    os.environ["TMP"] = os.environ["TEMP"] = str(work)
    prepare(cache)
    subprocess.run(["cmake", "-S", ".", "-B", "out", "-G", "Ninja",
                    "-DCMAKE_BUILD_TYPE=Release", f"-DPython_EXECUTABLE={sys.executable}"], check=True)
    subprocess.run(["cmake", "--build", "out", "--parallel", "2"], check=True)
    pack()
