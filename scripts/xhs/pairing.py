"""本地 Bridge 配对。随机密钥不通过 WebSocket 发送。"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

CONFIG = Path.home() / ".xhs" / "bridge.json"
ID = re.compile("[a-p]{32}")
HEX = re.compile("[a-f0-9]{64}")


def pair(extension_id: str) -> str:
    if not ID.fullmatch(extension_id):
        raise ValueError("请输入 chrome://extensions 中的 32 位扩展 ID")
    CONFIG.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    key = secrets.token_hex(32)
    with tempfile.NamedTemporaryFile("w", dir=CONFIG.parent, delete=False) as f:
        json.dump({"extension_id": extension_id, "key": key}, f)
    os.replace(f.name, CONFIG)
    return key


def load_pair() -> tuple[str, str]:
    try:
        data = json.loads(CONFIG.read_text(encoding="utf8"))
        ext, key = data["extension_id"], data["key"]
        if ID.fullmatch(ext) and HEX.fullmatch(key):
            return f"chrome-extension://{ext}", key
    except (OSError, KeyError, ValueError, TypeError):
        pass
    raise RuntimeError("请先在本机终端运行 uv run python scripts/cli.py pair --extension-id 扩展ID")


def local_port(url: str) -> int:
    u = urlsplit(url)
    if (
        u.scheme != "ws"
        or u.hostname not in {"127.0.0.1", "localhost", "::1"}
        or u.username is not None
        or u.query
        or u.fragment
        or u.path not in ("", "/")
        or not u.port
    ):
        raise ValueError("Bridge 只支持本机 ws 地址和明确端口")
    return u.port


def proof(key: str, side: str, role: str, client: str, server: str) -> str:
    if not HEX.fullmatch(client) or not HEX.fullmatch(server):
        raise ValueError("无效配对握手")
    message = f"xhs-v1:{side}:{role}:{client}:{server}"
    return hmac.new(key.encode(), message.encode(), hashlib.sha256).hexdigest()


def authenticate_cli(ws, key: str) -> None:
    client = secrets.token_hex(32)
    ws.send(json.dumps({"role": "cli", "nonce": client}))
    response = json.loads(ws.recv(timeout=5))
    server = response["nonce"]
    if not hmac.compare_digest(response["proof"], proof(key, "server", "cli", client, server)):
        raise RuntimeError("Bridge 身份验证失败，请检查配对配置")
    ws.send(json.dumps({"proof": proof(key, "client", "cli", client, server)}))
    if json.loads(ws.recv(timeout=5)).get("ready") is not True:
        raise RuntimeError("Bridge 配对失败")
