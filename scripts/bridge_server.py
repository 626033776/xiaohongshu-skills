"""XHS Extension Bridge Server

Extension 连接到这里（WebSocket），CLI 命令通过同一端口发送（role=cli），
Bridge 将命令路由给 Extension 并把结果返回给 CLI。

启动方式：
    python scripts/bridge_server.py

端口：9333（可通过 --port 覆盖）
"""

from __future__ import annotations

import argparse
import asyncio
import hmac
import json
import logging
import secrets
import sys
import uuid
from typing import Any

from websockets.asyncio.server import ServerConnection, serve
from xhs.pairing import load_pair, proof

logger = logging.getLogger("xhs-bridge")


class BridgeServer:
    def __init__(self, origin: str, key: str) -> None:
        self.origin, self.key = origin, key
        self._extension_ws: ServerConnection | None = None
        self._pending: dict[str, asyncio.Future[Any]] = {}

    async def handle(self, ws: ServerConnection) -> None:
        try:
            async with asyncio.timeout(10):
                hello = json.loads(await ws.recv())
                role, client = hello["role"], hello["nonce"]
                origin = ws.request.headers.get("Origin")
                if (role, origin) not in (("cli", None), ("extension", self.origin)):
                    return
                server = secrets.token_hex(32)
                await ws.send(
                    json.dumps(
                        {"nonce": server, "proof": proof(self.key, "server", role, client, server)}
                    )
                )
                reply = json.loads(await ws.recv())
                if not hmac.compare_digest(
                    reply["proof"], proof(self.key, "client", role, client, server)
                ):
                    return
                if role == "extension":
                    if self._extension_ws is not None:
                        return
                    self._extension_ws = ws
                await ws.send('{"ready":true}')
            if role == "extension":
                await self._handle_extension(ws)
            else:
                msg = json.loads(await asyncio.wait_for(ws.recv(), 10))
                if isinstance(msg, dict):
                    await self._handle_cli(ws, msg)
        except Exception as exc:
            logger.warning("Bridge 会话已关闭 (%s)", type(exc).__name__)
        finally:
            if self._extension_ws is ws:
                self._extension_ws = None
                for future in self._pending.values():
                    if not future.done():
                        future.set_exception(ConnectionError("Extension 断开连接"))
                self._pending.clear()

    # ─── Extension 端（长连接） ───────────────────────────────────────

    async def _handle_extension(self, ws: ServerConnection) -> None:
        logger.info("Extension 已连接")
        async for raw in ws:
            msg = json.loads(raw)
            future = self._pending.pop(msg.get("id"), None)
            if future and not future.done():
                future.set_result(msg)

    # ─── CLI 端（短连接，发一条命令，收一条回复） ─────────────────────

    async def _handle_cli(self, ws: ServerConnection, msg: dict) -> None:
        # 特殊命令：查询 server/extension 状态，无需转发
        if msg.get("method") == "ping_server":
            await ws.send(
                json.dumps({"result": {"extension_connected": self._extension_ws is not None}})
            )
            return

        if not self._extension_ws:
            await ws.send(
                json.dumps({"error": "Extension 未连接，请确认浏览器已安装并启用 XHS Bridge 扩展"})
            )
            return

        msg_id = str(uuid.uuid4())
        msg["id"] = msg_id

        loop = asyncio.get_event_loop()
        future: asyncio.Future[Any] = loop.create_future()
        self._pending[msg_id] = future

        try:
            await self._extension_ws.send(json.dumps(msg))
            result = await asyncio.wait_for(future, timeout=310.0)
            await ws.send(json.dumps(result))
        except asyncio.TimeoutError:
            self._pending.pop(msg_id, None)
            await ws.send(json.dumps({"error": "命令执行超时（310s）"}))
        except ConnectionError as e:
            await ws.send(json.dumps({"error": str(e)}))
        finally:
            self._pending.pop(msg_id, None)


async def main(port: int) -> None:
    server = BridgeServer(*load_pair())
    async with serve(
        server.handle, "localhost", port, origins=[None, server.origin], max_size=50 * 1024 * 1024
    ):
        logger.info("Bridge server 已启动: ws://localhost:%d", port)
        logger.info("等待浏览器扩展连接...")
        while True:
            await asyncio.sleep(2)
            if load_pair() != (server.origin, server.key):
                return  # 重新配对后使旧连接失效


if __name__ == "__main__":
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    if sys.stdout and hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    parser = argparse.ArgumentParser(description="XHS Extension Bridge Server")
    parser.add_argument("--port", type=int, default=9333, help="监听端口（默认 9333）")
    args = parser.parse_args()

    asyncio.run(main(args.port))
