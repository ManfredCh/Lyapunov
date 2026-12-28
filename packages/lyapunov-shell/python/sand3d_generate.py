"""由本地固定模板构造可视资产。输入为宿主核对过的毫米制 JSON，模型不能传代码或路径。"""
import json
import math
import os
from pathlib import Path
import re
import struct
import sys
import time
import traceback
import xml.etree.ElementTree as ET
import zipfile


def checked_input():
    if not sys.flags.isolated or not sys.dont_write_bytecode or len(sys.argv) != 2 or len(sys.argv[1]) > 2048:
        raise ValueError("需要隔离解释器和一份参数")
    spec = json.loads(sys.argv[1])
    if not isinstance(spec, dict):
        raise ValueError("资产参数格式错误")
    kind = spec.get("kind")
    ranges = {
        "plate": [(60, 220), (30, 120), (3, 15), (2, 10), (20, 180)],
        "table": [(300, 3000), (250, 2000), (200, 1500)],
        "door": [(400, 1800), (20, 100), (800, 3500)],
        "box": [(5, 5000)] * 3,
    }[kind]
    names = ["width", "depth", "height", "holeDiameter", "holePitch"][:len(ranges)]
    if set(spec) != {"kind", "color", *names} or not re.fullmatch("#[a-fA-F0-9]{6}", spec["color"]):
        raise ValueError("模板不支持这些字段")
    for key, (low, high) in zip(names, ranges):
        x = spec[key]
        if type(x) not in (int, float) or not math.isfinite(x) or not low <= x <= high:
            raise ValueError("尺寸越界")
    if kind == "plate" and spec["width"] - spec["holeDiameter"] - spec["holePitch"] < 4:
        raise ValueError("孔距过大")
    return spec


def build(s, spec):
    w, d, h, color = (spec[k] for k in ("width", "depth", "height", "color"))

    def box(name, size, pos, tint, material="painted_metal"):
        part = s.at(s.box(name, *size), x=pos[0], y=pos[1], z=pos[2])
        s.material(part, material, color=tint)
        return part

    if spec["kind"] == "box":
        return box("block", (w, d, h), (0, 0, 0), color)
    if spec["kind"] == "plate":
        part = s.extrude("camera_mount", s.rect(w, d, r=min(5, d / 8)), h)
        s.hole(part, spec["holeDiameter"], on=s.grid(2, 1, spec["holePitch"], 0))
        s.material(part, "painted_metal", color=color)
        return part
    if spec["kind"] == "table":
        thickness = min(36, h / 15)
        leg = min(65, d / 9, w / 10)
        top = box("top", (w, d, thickness), (0, 0, h - thickness), color, "oak")
        legs = [box("leg_" + str(i), (leg, leg, h - thickness),
                    (x * (w / 2 - leg), y * (d / 2 - leg), 0), "#394D59")
                for i, (x, y) in enumerate([(-1, -1), (-1, 1), (1, 1), (1, -1)])]
        return s.group("table", top, *legs)

    # 铰链绕 Z 轴旋转。门扇下沿离地 12 毫米，宽高指门扇，成品包围盒包含门框和把手。
    edge, metal = "#334B5F", "#C99348"
    fixed = [box("left", (70, d + 70, h + 40), (-60, 0, 0), edge),
             box("right", (70, d + 70, h + 40), (w + 55, 0, 0), edge),
             box("header", (w + 185, d + 70, 80), (w / 2 - 2.5, 0, h + 40), edge)]
    for i, offset in enumerate((.12, .47, .86)):
        pin = s.at(s.cylinder("pin_" + str(i), 20, 80), x=0, y=0, z=h * offset)
        s.material(pin, "brass", color=metal)
        fixed.append(pin)
        fixed.append(box("bracket_" + str(i), (35, 14, 80), (-20, 0, h * offset), metal))
    leaf = box("leaf", (w, d, h), (w / 2, 0, 12), color, "oak")
    x = w - min(120, w * .16)
    moving = [leaf, box("guard", (w - 30, 4, h * .07), (w / 2, -d / 2 - 2, 38), metal)]
    for i, z in enumerate((h / 2 - 100, h / 2 + 100)):
        moving.append(box("grip_joint_" + str(i), (24, 60, 24), (x, -d / 2 - 30, z), metal, "brass"))
    grip = s.at(s.cylinder("grip", 26, 260), x=x, y=-d / 2 - 60, z=h / 2 - 120)
    s.material(grip, "brass", color=metal)
    door = s.group("door", *moving, grip)
    s.joint("open", door, s.bbox(fixed[3], "+Z"), axis="+Z", range=(0, 95))
    return s.group("doorway", *fixed, door)


def main():
    tic = time.monotonic()
    spec = checked_input()
    target = Path.cwd() / "output"
    target.mkdir(mode=0o700)
    if hasattr(os, "sched_getaffinity"):
        os.sched_setaffinity(0, set(sorted(os.sched_getaffinity(0))[:2]))
    import bpy
    import numpy as np
    import sand3d as s

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.context.scene.render.threads_mode = "FIXED"
    bpy.context.scene.render.threads = 2
    root = build(s, spec)
    bpy.context.view_layer.update()
    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    pts = np.asarray([tuple(o.matrix_world @ v.co) for o in meshes for v in o.data.vertices])
    if not len(pts) or not np.isfinite(pts).all():
        raise ValueError("未得到有效网格")
    bounds = np.ptp(pts, axis=0)
    dimensions = [spec[k] for k in ("width", "depth", "height")]
    if spec["kind"] == "door":
        dimensions = [dimensions[0] + 185, dimensions[1] + 108, dimensions[2] + 120]
    if not np.allclose(bounds, dimensions, atol=.1):
        raise ValueError("实际尺寸与模板不符")
    faces = sum(len(o.data.polygons) for o in meshes)
    for ext in ("glb", "usda", "urdf"):
        s.export(root, str(target / ("asset." + ext)))
    glb = (target / "asset.glb").read_bytes()
    magic, version, size, length, typ = struct.unpack("<4s4I", glb[:20])
    if magic != b"glTF" or version != 2 or size != len(glb) or typ != 0x4E4F534A:
        raise ValueError("GLB 头无效")
    document = json.loads(glb[20:20 + length])
    if not document["meshes"] or not faces:
        raise ValueError("缺少几何")
    urdf = target / "asset.urdf"
    tree = ET.parse(urdf)
    if spec["kind"] == "door" and tree.find("joint[@type='revolute']") is None:
        raise ValueError("未导出铰链")
    obj_names = sorted({node.attrib["filename"] for node in tree.iter("mesh")})
    if not obj_names:
        raise ValueError("缺少 URDF 关联网格")
    with zipfile.ZipFile(target / "asset.zip", "x", zipfile.ZIP_DEFLATED) as archive:
        archive.write(urdf, urdf.name)
        for name in obj_names:
            if not re.fullmatch(r"asset_meshes/[a-zA-Z0-9_-]+\.obj", name):
                raise ValueError("导出路径异常")
            p = target / name
            if p.resolve() != p or not p.is_file():
                raise ValueError("URDF 网格缺失")
            archive.write(p, name)
    info = {"vertices": len(pts), "faces": faces, "boundsMm": bounds.tolist(),
            "sand3d": s.__version__, "blender": bpy.app.version_string,
            "seconds": time.monotonic() - tic}
    print("SAND3D_RESULT " + json.dumps(info, allow_nan=False), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        traceback.print_exc()
        sys.stderr.flush()
        os._exit(1)
    # Blender 模块的部分几何操作会在解释器退出阶段阻塞。文件均在此之前关闭。
    os._exit(0)
