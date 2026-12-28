"""用用户明确选择的本机视觉服务定位物体，仅传单帧 RGB 与目标名称。"""
import base64
import http.client
import json
import os
import re
import socket
import stat
import struct
import zlib

import numpy as np


_ENDPOINT = re.compile(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})/v1(?:/chat/completions)?/?")
_MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}")
_LIMIT = 32768
_TIMEOUT = 4.0
_PROMPT = (
    'You are an object detector. Inspect the visible objects independently of the query. '
    'Report a tight box only when the object is clearly identifiable as the exact class requested. '
    'Never choose another item because it is the only thing in view. Ignore objects likely hidden behind walls. '
    'If no exact visible match or more than one match, answer {"bbox_2d":null}. '
    'For one exact match answer {"bbox_2d":[x1,y1,x2,y2]} with integer coordinates 0..1000. No other text.'
)


def _settings():
    address = os.environ.get("LYAPUNOV_S1_URL", "")
    model = os.environ.get("LYAPUNOV_S1_MODEL", "")
    path = os.environ.get("LYAPUNOV_S1_KEY_FILE", "")
    if not (address and model and path):
        raise RuntimeError("S1_OBJECT_NOT_CONFIGURED")
    match = _ENDPOINT.fullmatch(address)
    if not match or not 1 <= int(match[1]) <= 65535 or not _MODEL.fullmatch(model):
        raise RuntimeError("S1_OBJECT_INVALID_CONFIG")
    if not os.path.isabs(path) or not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "getuid"):
        raise RuntimeError("S1_OBJECT_INVALID_KEY")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            st = os.fstat(fd)
            if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_nlink != 1
                    or stat.S_IMODE(st.st_mode) not in (0o400, 0o600) or not 1 <= st.st_size <= 4096):
                raise RuntimeError("S1_OBJECT_INVALID_KEY")
            key = os.read(fd, 4097).rstrip(b"\r\n")
        finally:
            os.close(fd)
    except (OSError, ValueError):
        raise RuntimeError("S1_OBJECT_INVALID_KEY") from None
    if not re.fullmatch(rb"[!-~]{1,4096}", key):
        raise RuntimeError("S1_OBJECT_INVALID_KEY")
    return int(match[1]), model, key.decode("ascii")


def check_config():
    """只做本地检查，不打开网络连接，不保存凭据。"""
    _settings()


def _rgb_url(rgb):
    if (not isinstance(rgb, np.ndarray) or rgb.dtype != np.uint8 or rgb.ndim != 3
            or rgb.shape[2] != 3 or min(rgb.shape[:2]) < 1 or max(rgb.shape[:2]) > 2048):
        raise RuntimeError("S1_OBJECT_INVALID_RGB")
    height, width = rgb.shape[:2]

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    rows = np.zeros((height, 1 + 3 * width), dtype=np.uint8)
    rows[:, 1:] = rgb.reshape(height, 3 * width)
    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(rows.tobytes(), 1))
           + chunk(b"IEND", b""))
    return "data:image/png;base64," + base64.b64encode(png).decode("ascii")


def _unique(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError("duplicate key")
        obj[key] = value
    return obj


def _decode(text):
    try:
        return json.loads(text, object_pairs_hook=_unique, parse_constant=_invalid)
    except (TypeError, ValueError, RecursionError, UnicodeError):
        raise RuntimeError("S1_OBJECT_INVALID_RESPONSE") from None


def _invalid(_):
    raise ValueError("invalid JSON value")


def _box(text):
    if not isinstance(text, str) or len(text) > 256:
        raise RuntimeError("S1_OBJECT_INVALID_RESPONSE")
    value = _decode(text)
    if type(value) is not dict or set(value) != {"bbox_2d"}:
        raise RuntimeError("S1_OBJECT_INVALID_RESPONSE")
    box = value["bbox_2d"]
    if box is None:
        return None
    if (type(box) is not list or len(box) != 4 or any(type(v) is not int for v in box)
            or not 0 <= box[0] < box[2] <= 1000 or not 0 <= box[1] < box[3] <= 1000):
        raise RuntimeError("S1_OBJECT_INVALID_BOX")
    return tuple(box)


def _request(port, model, key, data):
    # 保持本机直连。禁止代理、重定向和重试，不向日志转写模型正文或服务报错。
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=_TIMEOUT)
    try:
        client.request("POST", "/v1/chat/completions", body=data, headers={
            "Content-Type": "application/json", "Authorization": "Bearer " + key,
        })
        response = client.getresponse()
        if response.status != 200:
            raise RuntimeError("S1_OBJECT_SERVICE_ERROR")
        raw = response.read(_LIMIT + 1)
    except (TimeoutError, socket.timeout):
        raise RuntimeError("S1_OBJECT_TIMEOUT") from None
    except (OSError, http.client.HTTPException):
        raise RuntimeError("S1_OBJECT_UNAVAILABLE") from None
    finally:
        client.close()
    if len(raw) > _LIMIT:
        raise RuntimeError("S1_OBJECT_INVALID_RESPONSE")
    body = _decode(raw)
    if (type(body) is not dict or body.get("model", model) != model
            or not isinstance(body.get("choices"), list) or len(body["choices"]) != 1):
        raise RuntimeError("S1_OBJECT_INVALID_RESPONSE")
    choice = body["choices"][0]
    if type(choice) is not dict or choice.get("finish_reason") != "stop":
        raise RuntimeError("S1_OBJECT_INCOMPLETE")
    message = choice.get("message")
    if (type(message) is not dict or message.get("role") != "assistant"
            or message.get("tool_calls") or message.get("function_call")):
        raise RuntimeError("S1_OBJECT_INVALID_RESPONSE")
    return _box(message.get("content"))


def locate_object(rgb, query):
    """返回千分制框或 None。异常交给上层停止，不使用旧结果。"""
    if (not isinstance(query, str) or not 1 <= len(query) <= 120 or not query.strip()
            or not query.isprintable()):
        raise RuntimeError("S1_OBJECT_INVALID_QUERY")
    port, model, key = _settings()
    payload = {
        "model": model, "temperature": 0, "max_tokens": 48, "stream": False,
        "messages": [
            {"role": "system", "content": _PROMPT},
            {"role": "user", "content": [
                {"type": "image_url", "image_url": {"url": _rgb_url(rgb)}},
                {"type": "text", "text": json.dumps({"query": query.strip()}, ensure_ascii=False)},
            ]},
        ],
    }
    return _request(port, model, key, json.dumps(payload, ensure_ascii=False).encode("utf-8"))


def track_object(rgb, query):
    """与 track_color 一致，中心向右为正。过小或不可见时不返回方向。"""
    box = locate_object(rgb, query)
    if box is None:
        return None, 0.
    x1, y1, x2, y2 = box
    area = (x2 - x1) * (y2 - y1) / 1_000_000
    if area * rgb.shape[0] * rgb.shape[1] < 9:
        return None, 0.
    return (x1 + x2) / 1000. - 1., area
