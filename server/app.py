"""LiveAvatar Web：浏览器端推理 + 服务端只做 ASR / LLM / TTS。

没有 WebRTC：视频由浏览器自己用 ONNX Runtime Web 生成，服务端只负责：
  /api/asr       语音识别（Qwen-Audio-ASR）
  /api/chat      Coze 流式对话 + Qwen 实时 TTS，SSE 推文本与 PCM
  /api/interrupt 打断本轮播报
其余是静态资源（模型、素材、前端页面）。

启动：
  python server/app.py            # 默认 127.0.0.1:7861
"""

from __future__ import annotations

import json
import mimetypes
import os
import shutil
import subprocess
import tempfile
import uuid
from pathlib import Path
from queue import Empty, Queue

from flask import Flask, Response, abort, jsonify, request, send_from_directory

import asr
import chat

# Windows 上 .mjs/.wasm 常被识别成 text/plain，模块和 wasm 流式编译都会失败。
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("image/webp", ".webp")

PROJECT = Path(__file__).resolve().parent.parent
CLIENT_DIR = PROJECT / "client"
ASSETS_DIR = PROJECT / "assets"
IMGS_DIR = ASSETS_DIR / "imgs"
MODELS_DIR = PROJECT / "models"

CONFIG_PATH = Path(__file__).resolve().parent / "config.yml"


def _load_config() -> tuple[str, dict]:
    """读取 config.yml：返回 (默认数字人, {id: 配置})。"""
    if not CONFIG_PATH.exists():
        return "", {}
    import yaml

    data = yaml.safe_load(CONFIG_PATH.read_text(encoding="utf-8")) or {}
    avatars = {
        str(key): value
        for key, value in (data.get("avatars") or {}).items()
        if isinstance(value, dict)
    }
    default = (
        os.environ.get("LIVEAVATAR_AVATAR")
        or str(data.get("default") or "")
        or next(iter(avatars), "")
    )
    return default, avatars


DEFAULT_AVATAR, AVATARS = _load_config()
MAX_UPLOAD = 32 * 1024 * 1024

# 可选：模型/素材/ORT wasm 放在 OSS 时填对象存储前缀（不含结尾斜杠），
# 例如 https://ref-image.oss-cn-shanghai.aliyuncs.com/liveavatar
ASSET_BASE = os.environ.get("LIVEAVATAR_ASSET_BASE", "").rstrip("/")

app = Flask(__name__, static_folder=None)
app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD


@app.after_request
def _no_cache(response: Response) -> Response:
    if request.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    elif response.mimetype == "text/html" or request.path.endswith((".js", ".mjs", ".css")):
        # 前端代码必须每次回源校验，否则改了 worker.js 浏览器还在跑旧模块。
        response.headers["Cache-Control"] = "no-cache"
    # 跨源隔离：让 onnxruntime-web 的 wasm 线程（SharedArrayBuffer）可用。
    response.headers["Cross-Origin-Opener-Policy"] = "same-origin"
    response.headers["Cross-Origin-Embedder-Policy"] = "require-corp"
    return response


def _avatar_meta(avatar: str) -> dict:
    path = ASSETS_DIR / avatar / "meta.json"
    if not path.exists():
        raise FileNotFoundError(
            f"缺少素材索引 {path}，先运行 tools/prepare_assets.py"
        )
    return json.loads(path.read_text(encoding="utf-8"))


def _to_wav16k(source: Path, target: Path) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        raise RuntimeError("未找到 ffmpeg，请先安装并加入 PATH")
    command = [
        ffmpeg, "-y", "-loglevel", "error", "-i", str(source),
        "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(target),
    ]
    proc = subprocess.run(command, capture_output=True, text=True, errors="replace")
    if proc.returncode != 0:
        raise RuntimeError("音频转码失败：" + proc.stderr[-500:])


@app.get("/")
def index() -> Response:
    return send_from_directory(CLIENT_DIR, "index.html")


@app.get("/<path:filename>")
def client_files(filename: str) -> Response:
    clean = filename.strip("/")
    target = CLIENT_DIR / clean if clean else None
    if target is not None and target.is_file():
        return send_from_directory(CLIENT_DIR, clean)
    # /<数字人 id>：单段、无扩展名，返回主页面，由前端读 location.pathname 决定加载谁
    if not clean or ("/" not in clean and "." not in clean):
        return send_from_directory(CLIENT_DIR, "index.html")
    abort(404)


def _resolve_avatar(value: str | None) -> str:
    """把请求里的 id 解析成已配置的数字人；空值用默认。"""
    avatar = (value or "").strip() or DEFAULT_AVATAR
    if avatar not in AVATARS:
        raise LookupError(avatar or "未配置数字人")
    return avatar


def _image_url(value: str | None) -> str:
    """config.yml 里的图片路径 → 可访问 URL；完整地址原样返回，留空返回空串。"""
    value = (value or "").strip()
    if not value:
        return ""
    if value.startswith(("http://", "https://", "//", "/")):
        return value
    rel = value[len("assets/"):] if value.startswith("assets/") else value
    rel = rel[len("imgs/"):] if rel.startswith("imgs/") else rel
    return f"/assets/imgs/{rel}"


@app.get("/api/config")
def config() -> Response:
    try:
        avatar = _resolve_avatar(request.args.get("avatar"))
    except LookupError as exc:
        return jsonify(error=f"未知数字人：{exc}"), 404
    try:
        meta = _avatar_meta(avatar)
    except FileNotFoundError as exc:
        return jsonify(error=str(exc)), 500
    # 大文件（模型 / 素材 / ORT wasm）配了 OSS 就从对象存储取；留空走本机路由。
    # 注意 OSS 上的目录叫 avatars/，本机路由是 /assets/。
    if ASSET_BASE:
        models_base = f"{ASSET_BASE}/models"
        asset_base = f"{ASSET_BASE}/avatars/{avatar}"
        ort_wasm = f"{ASSET_BASE}/ort/"
        # VAD 是独立的一份 ORT 运行时，和主推理那套不共用
        vad_base = f"{ASSET_BASE}/vad"
    else:
        models_base = "/models"
        asset_base = f"/assets/{avatar}"
        ort_wasm = "/vendor/ort/"
        vad_base = "/vad"
    return jsonify(
        avatar=avatar,
        name=str(AVATARS[avatar].get("name") or avatar),
        background=_image_url(AVATARS[avatar].get("background")),
        logo=_image_url(AVATARS[avatar].get("logo")),
        meta=meta,
        models={
            "feather": f"{models_base}/live_hubert.onnx",
            "visual": f"{models_base}/{avatar}.onnx",
        },
        media={
            "loop": f"{asset_base}/loop.mp4",
            "faces": f"{asset_base}/faces",
            # 离线 RVM 抠像蒙版；素材没跑抠像脚本时为 None，前端回退不透明画面
            "mask": f"{asset_base}/{meta['mask']}" if meta.get("mask") else None,
            # 贴片 alpha 卡：让模型输出的脸部贴片也按蒙版裁边，去掉卡片里的原背景
            "patch_alpha": (
                f"{asset_base}/{meta['patch_alpha']}" if meta.get("patch_alpha") else None
            ),
            "vad": f"{vad_base}/silero_vad.onnx",
        },
        ort={
            "script": "/vendor/ort/ort.webgpu.min.js",
            "wasm": ort_wasm,
            "vad_wasm": f"{vad_base}/",
        },
        audio={},
    )


@app.get("/models/<path:filename>")
def model_files(filename: str) -> Response:
    return send_from_directory(MODELS_DIR, filename)


@app.get("/assets/imgs/<path:filename>")
def image_files(filename: str) -> Response:
    return send_from_directory(IMGS_DIR, filename)


@app.get("/assets/<avatar>/<path:filename>")
def asset_files(avatar: str, filename: str) -> Response:
    return send_from_directory(ASSETS_DIR / avatar, filename)


@app.get("/vendor/<path:filename>")
def vendor_files(filename: str) -> Response:
    return send_from_directory(CLIENT_DIR / "vendor", filename)


def _asr_response() -> Response:
    upload = request.files.get("audio")
    if upload is None or not upload.filename:
        return jsonify(error="没有收到音频"), 400
    suffix = Path(upload.filename).suffix.lower() or ".webm"
    with tempfile.TemporaryDirectory() as tmp:
        raw = Path(tmp) / f"input{suffix}"
        upload.save(raw)
        wav = Path(tmp) / "converted.wav"
        try:
            _to_wav16k(raw, wav)
            text = asr.recognize(wav.read_bytes(), fmt="wav")
        except Exception as exc:  # noqa: BLE001
            return jsonify(error=str(exc)), 502
    return jsonify(text=text, empty=not text.strip())


@app.post("/api/asr")
def api_asr() -> Response:
    """网页版前端内部接口：同源调用，不做鉴权。"""
    return _asr_response()


def _sse_response(events: Queue, prefix: list[dict] | None = None) -> Response:
    """把事件队列转成 SSE 响应；队列里出现 done/error 即结束。"""

    def stream():
        for item in prefix or []:
            yield "data: " + json.dumps(item, ensure_ascii=False) + "\n\n"
        while True:
            try:
                item = events.get(timeout=15)
            except Empty:
                yield ": keep-alive\n\n"
                continue
            if item is None:
                break
            yield "data: " + json.dumps(item, ensure_ascii=False) + "\n\n"
            if item.get("type") in ("done", "error"):
                break

    return Response(
        stream(),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


def _chat_response() -> Response:
    payload = request.get_json(silent=True) or {}
    text = (payload.get("text") or "").strip()
    session_id = str(payload.get("sessionid") or uuid.uuid4().hex)
    if not text:
        return jsonify(error="内容为空"), 400

    try:
        avatar = _resolve_avatar(payload.get("avatar"))
    except LookupError as exc:
        return jsonify(error=f"未知数字人：{exc}"), 404
    profile = {**AVATARS[avatar], "avatar": avatar}

    events: Queue = Queue()
    chat.start(session_id, text, events, profile)
    return _sse_response(events, [{"type": "session", "sessionid": session_id}])


@app.post("/api/chat")
def api_chat() -> Response:
    """网页版前端内部接口：同源调用，不做鉴权。"""
    return _chat_response()


@app.post("/api/interrupt")
def api_interrupt() -> Response:
    payload = request.get_json(silent=True) or {}
    chat.interrupt(str(payload.get("sessionid") or ""))
    return jsonify(ok=True)


@app.post("/api/reset")
def api_reset() -> Response:
    payload = request.get_json(silent=True) or {}
    chat.reset_conversation(str(payload.get("sessionid") or ""))
    return jsonify(ok=True)


@app.get("/api/health")
def api_health() -> Response:
    avatars = {
        name: {
            "ready": (ASSETS_DIR / name / "meta.json").exists()
            and (MODELS_DIR / f"{name}.onnx").exists(),
        }
        for name in AVATARS
    }
    return jsonify(ok=True, default=DEFAULT_AVATAR, avatars=avatars)


@app.get("/api/avatars")
def api_avatars() -> Response:
    return jsonify(
        default=DEFAULT_AVATAR,
        avatars=[
            {"id": key, "name": str(value.get("name") or key)}
            for key, value in AVATARS.items()
        ],
    )


if __name__ == "__main__":
    port = int(os.environ.get("LIVEAVATAR_WEB_PORT", "7861"))
    host = os.environ.get("LIVEAVATAR_WEB_HOST", "127.0.0.1")
    print(f"[web] client   = {CLIENT_DIR}")
    print(f"[web] default  = {DEFAULT_AVATAR}")
    for name in AVATARS:
        print(f"[web] avatar   = {name}")
    print(f"[web] models   = {MODELS_DIR}")
    print(f"[web] http://{host}:{port}/")
    app.run(host=host, port=port, threaded=True)
