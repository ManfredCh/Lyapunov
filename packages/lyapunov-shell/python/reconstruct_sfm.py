"""CPU SfM worker. Python 3.12, pycolmap 4.2.1, numpy 2.2.6, Pillow 11.3.0.
Video requires FFmpeg and ffprobe on PATH. stdout is newline-delimited JSON.
"""
import argparse
import json
import math
import os
from pathlib import Path
import subprocess
import tempfile
import time

PHOTOS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"}
VIDEOS = {".mov": "mov", ".mp4": "mov", ".m4v": "mov", ".mkv": "matroska",
          ".webm": "matroska", ".avi": "avi"}
THREADS = min(4, os.cpu_count() or 1)


def emit(**values):
    print(json.dumps(values, ensure_ascii=False, allow_nan=False), flush=True)


def media_command(tool, path, *args):
    # Only demux local movie containers. Do not interpret a renamed playlist.
    cmd = [tool, "-v", "error", "-protocol_whitelist", "file", "-f",
           VIDEOS[path.suffix.lower()], "-threads", str(THREADS), "-i", str(path), *args]
    proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True)
    if proc.returncode:
        raise ValueError(f"{path.name} {tool} 解码失败 {proc.stderr.decode(errors='replace')[-500:]}")
    return proc.stdout


def video_info(path, fps):
    data = json.loads(media_command("ffprobe", path, "-select_streams", "V:0",
                                    "-show_entries", "stream=duration,avg_frame_rate:format=duration",
                                    "-of", "json"))
    if not data.get("streams"):
        raise ValueError(f"{path.name} 缺少视频流")
    stream = data["streams"][0]
    duration = float(stream.get("duration") or data.get("format", {}).get("duration", 0))
    if not math.isfinite(duration) or duration <= 0:
        raise ValueError(f"{path.name} 无法确定时长，无法跨全程采样")
    num, den = map(int, stream["avg_frame_rate"].split("/"))
    rate = min(fps, num / den) if num and den else fps
    return duration, max(1, round(duration * rate))


def prepare(args, raw, report):
    from PIL import Image, ImageOps
    files = sorted(p for p in args.input.iterdir()
                   if p.suffix.lower() in PHOTOS | VIDEOS.keys() and p.is_file())
    if not files or any(p.is_symlink() for p in files):
        raise ValueError("请选择包含照片或视频文件的目录，不支持符号链接")
    # Allocate the budget along the entire ordered input timeline, including both ends.
    sources = [(p, *video_info(p, args.fps)) if p.suffix.lower() in VIDEOS
               else (p, None, 1) for p in files]
    total = sum(n for _, _, n in sources)
    count = min(total, args.max_frames)
    if count < 3:
        raise ValueError("至少需要三个重叠视角，请增加照片、视频时长或抽帧频率")
    indices = iter(round(i * (total - 1) / (count - 1)) for i in range(count))
    index = next(indices)
    cursor = 0
    manifest = []
    lenses = set()
    for path, duration, length in sources:
        selected = []
        while index < cursor + length:
            selected.append(index - cursor)
            index = next(indices, total)
        cursor += length
        if not selected:
            continue
        start = len(manifest)
        if duration is None:
            with Image.open(path) as original:
                # 连拍的同一镜头可共用内参，混合设备、焦距或分辨率则分开估计。
                exif = original.getexif()
                lenses.add((original.size, exif.get(271), exif.get(272), str(exif.get(37386)), exif.get(274)))
                image = ImageOps.exif_transpose(original).convert("RGB")
                if image.width > args.max_width:
                    height = max(1, round(image.height * args.max_width / image.width))
                    image = image.resize((args.max_width, height), Image.Resampling.LANCZOS)
                image.save(raw / f"{start:08d}.png", compress_level=1)
        else:
            # fps bins span the full video, even when the requested rate exceeds the budget.
            size = len(selected)
            rate = size / duration
            filters = f"setpts=PTS-STARTPTS,fps={rate:.12f}:round=near,scale=min(iw\\,{args.max_width}):-1"
            media_command("ffmpeg", path, "-map", "0:V:0", "-vf", filters,
                          "-frames:v", str(size), "-threads", str(THREADS),
                          "-start_number", str(start), str(raw / "%08d.png"))
        for i in range(len(selected)):
            name = f"{start+i:08d}.png"
            if not (raw / name).is_file():
                raise ValueError(f"{path.name} 解码帧数少于预期，请检查视频时长或重新编码")
            entry = {"name": name, "source": path.name}
            if duration is not None:
                entry.update(sampleBin=i, bins=len(selected), durationSeconds=duration)
            manifest.append(entry)
        report["frames"] = len(manifest)
        emit(stage="sampling", status="running", frames=len(manifest), total=count)
    return manifest, len(lenses) == 1


def global_model(colmap, db, raw, models):
    # 固定镜头长序列先用匹配图标定焦距，再整体估计轨迹。不依赖 CUDA。
    calibration = colmap.ViewGraphCalibrationOptions(random_seed=0)
    if not colmap.calibrate_view_graph(db, calibration):
        return {}
    emit(stage="mapping",status="running",solver="glomap")
    options = colmap.GlobalPipelineOptions(num_threads=THREADS, random_seed=0)
    options.mapper.num_threads = THREADS
    options.mapper.global_positioning.use_gpu = False
    ceres = options.mapper.bundle_adjustment.ceres
    ceres.use_gpu = False
    ceres.solver_options.max_num_iterations = 20
    ceres.solver_options.num_threads = THREADS
    return colmap.global_mapping(db, str(raw), str(models), options)


def preview_camera(model):
    """Keep a real, well-tracked camera near the middle of the sequence."""
    images = sorted(model.images.values(), key=lambda image: image.name)
    if not images:
        return None
    middle = len(images) // 2
    radius = max(1, len(images) // 8)
    image = max(images[middle - radius:middle + radius + 1], key=lambda i: i.num_points3D)
    camera = image.camera
    rotation = image.cam_from_world().rotation.matrix()
    fov = math.degrees(2 * math.atan2(camera.height / 2, camera.focal_length_y))
    position = image.projection_center()
    if not all(math.isfinite(v) for v in (*position, *rotation.ravel(), fov)) or not 1 < fov < 170:
        return None
    # COLMAP 看向局部 +Z，局部 -Y 对应照片上方。位置和方向仍在训练器坐标系内。
    return dict(image=image.name, position=position.tolist(), forward=rotation[2].tolist(),
                up=(-rotation[1]).tolist(), fovYDeg=fov)


def solve(args, tmp, report):
    import pycolmap as colmap
    from PIL import Image

    colmap.logging.minloglevel = colmap.logging.WARNING
    report.update(pycolmap=colmap.__version__, stage="sampling", maxFrames=args.max_frames,
                  maxWidth=args.max_width, fps=args.fps)
    emit(**report)
    raw = tmp / "frames"
    raw.mkdir()
    manifest, same_lens = prepare(args, raw, report)
    db = str(tmp / "features.db")
    report.update(stage="features")
    emit(**report)
    extraction = colmap.FeatureExtractionOptions(num_threads=THREADS, use_gpu=False)
    # A single fixed-lens video shares its calibration. Independent photos can
    # have different focal lengths or resolutions even after resizing.
    one_video = "sampleBin" in manifest[0] and len({f["source"] for f in manifest}) == 1
    long_sequence = args.mode != "unordered" and len(manifest) >= 96
    shared = one_video or (same_lens and long_sequence and not any("sampleBin" in f for f in manifest))
    camera_mode = colmap.CameraMode.SINGLE if shared else colmap.CameraMode.AUTO
    report["sharedCalibration"] = shared
    if long_sequence:
        extraction.sift.max_num_features = 3072
    colmap.extract_features(db, str(raw), reader_options=colmap.ImageReaderOptions(camera_model="SIMPLE_RADIAL"),
                            camera_mode=camera_mode,
                            extraction_options=extraction, device=colmap.Device.cpu)
    report.update(stage="matching")
    emit(**report)
    matching = colmap.FeatureMatchingOptions(num_threads=THREADS, use_gpu=False)
    if args.mode != "unordered":
        pairs = colmap.SequentialPairingOptions(loop_detection=False, vocab_tree_path="",
                                                num_threads=THREADS)
        colmap.match_sequential(db, matching, pairs, device=colmap.Device.cpu)
    else:
        colmap.match_exhaustive(db, matching, device=colmap.Device.cpu)
    report.update(stage="mapping")
    emit(**report)
    models = tmp / "models"
    models.mkdir()
    results = {}
    if shared and args.mode == "sequential" and len(manifest) >= 256:
        report["solver"] = "glomap"
        emit(**report)
        try:
            results = global_model(colmap, db, raw, models)
        except (ValueError, RuntimeError) as error:
            report["globalError"] = type(error).__name__
        if not results or all(m.num_reg_images() < 3 or m.num_points3D() < 1 for m in results.values()):
            results = {}
            report["globalFallback"] = True
            models = tmp / "incremental"
            models.mkdir()
    if not results:
        report["solver"] = "incremental"
        emit(**report)
        options = colmap.IncrementalPipelineOptions(num_threads=THREADS, min_model_size=3,
                                                     ba_use_gpu=False, random_seed=0)
        if long_sequence:
            # 将全局迭代集中到跨度更大的里程碑。保留最终全局优化和真实配准数。
            options.ba_global_frames_ratio = 1.35
            options.ba_global_points_ratio = 1.35
            options.ba_global_max_num_iterations = 20
            options.ba_local_max_num_iterations = 12
            options.ba_global_max_refinements = 2
            options.ba_local_max_refinements = 1
        mapped = 0
        def registered():
            nonlocal mapped
            mapped += 1
            if mapped % 10 == 0:
                emit(stage="mapping", status="running", registrations=mapped, frames=len(manifest))
        results = colmap.incremental_mapping(db, str(raw), str(models), options, next_image_callback=registered)
    if not results:
        raise ValueError("无法解算相机，请使用纹理清晰且有平移视差的重叠视角，避免原地旋转")
    model = max(results.values(), key=lambda r: (r.num_reg_images(), r.num_points3D()))
    report.update(registeredImages=model.num_reg_images(), cameras=model.num_cameras(),
                  points3D=model.num_points3D(), models=len(results))
    if report["registeredImages"] < 3 or report["points3D"] < 1:
        raise ValueError("可用视角少于三个或没有三维点，请增加不同角度的重叠照片")
    report.update(stage="undistortion")
    emit(**report)
    best = tmp / "best"
    best.mkdir()
    model.write(str(best))
    dense = tmp / "dense"
    dense.mkdir()
    colmap.undistort_images(str(dense), str(best), str(raw),
                            undistort_options=colmap.UndistortCameraOptions(max_scale=1.0))
    output = colmap.Reconstruction(str(dense / "sparse"))
    if (output.num_reg_images() != report["registeredImages"]
            or output.num_points3D() != report["points3D"]
            or not output.num_cameras()
            or any(cam.model != colmap.CameraModelId.PINHOLE for cam in output.cameras.values())):
        raise ValueError("去畸变后的 PINHOLE 相机、视角或三维点校验失败")
    names = set()
    for image in output.images.values():
        camera = output.cameras[image.camera_id]
        with Image.open(dense / "images" / image.name) as frame:
            if frame.size != (camera.width, camera.height) or frame.width > args.max_width:
                raise ValueError(f"{image.name} 图像与相机尺寸不一致或超宽")
            frame.verify()
        names.add(image.name)
    if len(names) != output.num_reg_images() or not names <= {item["name"] for item in manifest}:
        raise ValueError("注册视角与输入图像清单不一致")
    for entry in manifest:
        entry["registered"] = entry["name"] in names
    (args.output / "frames.json").write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf8")
    (args.output / "sparse").mkdir()
    (dense / "sparse").rename(args.output / "sparse" / "0")
    (dense / "images").rename(args.output / "images")
    report.update(cameras=output.num_cameras(), cameraModel="PINHOLE", preview=preview_camera(output),
                  unregisteredImages=len(manifest) - len(names), scale="arbitrary")
    if len(names) != len(manifest):
        report["warning"] = "仅导出最大连通模型的已注册视角，详见 frames.json"


def main():
    parser = argparse.ArgumentParser(description="CPU COLMAP 相机解算与去畸变")
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--max-frames", type=int, default=120)
    parser.add_argument("--max-width", type=int, default=1600)
    parser.add_argument("--fps", type=float, default=2)
    parser.add_argument("--mode", choices=["sequential", "incremental", "unordered"], default="sequential")
    args = parser.parse_args()
    start = time.monotonic()
    report = dict(status="running", stage="prepare", mode=args.mode, frames=0,
                  registeredImages=0, cameras=0, points3D=0)
    emit(**report)
    try:
        args.output.mkdir(parents=True)
    except OSError as error:
        emit(stage="prepare", status="failed", error=f"需要全新输出目录 {error}")
        return 1
    try:
        if args.max_frames < 3 or args.max_width < 1 or not math.isfinite(args.fps) or args.fps <= 0:
            raise ValueError("帧数上限至少为 3，宽度和采样频率必须为正数")
        os.environ.update(OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS=str(THREADS))
        with tempfile.TemporaryDirectory(dir=args.output) as tmp:
            solve(args, Path(tmp), report)
        report.update(stage="done", status="completed")
    except Exception as error:
        report.update(status="failed", error=str(error) or type(error).__name__)
    report["elapsedSeconds"] = round(time.monotonic() - start, 3)
    try:
        (args.output / "summary.json").write_text(json.dumps(report, ensure_ascii=False), encoding="utf8")
    except OSError as error:
        report.update(status="failed", error=f"无法写入摘要 {error}")
    emit(**report)
    return int(report["status"] != "completed")


if __name__ == "__main__":
    raise SystemExit(main())
