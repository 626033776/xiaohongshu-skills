import asyncio
import json
import secrets

import pytest
from bridge_server import BridgeServer
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed, InvalidStatus
from xhs import pairing
from xhs.bridge import BridgePage


@pytest.mark.parametrize(
    "url", ["ws://example.org:9333", "ws://localhost.example.org:9333", "wss://localhost:1"]
)
def test_local_only(url):
    with pytest.raises(ValueError):
        BridgePage(url)


def test_bridge(tmp_path, monkeypatch):
    config = tmp_path / "bridge.json"
    monkeypatch.setattr(pairing, "CONFIG", config)
    key = pairing.pair("a" * 32)
    origin, stored = pairing.load_pair()
    assert key == stored
    server = BridgeServer(origin, key)

    async def extension(url, secret):
        ws = await connect(url, origin=origin, proxy=None)
        nonce = secrets.token_hex(32)
        await ws.send(json.dumps({"role": "extension", "nonce": nonce}))
        challenge = json.loads(await ws.recv())
        assert challenge["proof"] == pairing.proof(
            key, "server", "extension", nonce, challenge["nonce"]
        )
        await ws.send(
            json.dumps(
                {"proof": pairing.proof(secret, "client", "extension", nonce, challenge["nonce"])}
            )
        )
        assert json.loads(await ws.recv())["ready"]
        return ws

    async def scenario():
        async with serve(server.handle, "127.0.0.1", 0, origins=[None, origin]) as service:
            url = f"ws://127.0.0.1:{service.sockets[0].getsockname()[1]}"
            page = BridgePage(url)
            assert await asyncio.to_thread(page.is_server_running)
            assert not await asyncio.to_thread(page.is_extension_connected)
            with pytest.raises(InvalidStatus):
                await connect(url, origin="https://example.org", proxy=None)
            with pytest.raises(ConnectionClosed):
                await extension(url, "0" * 64)
            ws = await extension(url, key)
            with pytest.raises(ConnectionClosed):
                await extension(url, key)
            assert await asyncio.to_thread(page.is_extension_connected)
            task = asyncio.create_task(asyncio.to_thread(page.get_elements_count, ".demo"))
            msg = json.loads(await ws.recv())
            assert msg["method"] == "get_elements_count"
            await ws.send(json.dumps({"id": msg["id"], "result": 2}))
            assert await task == 2
            await ws.close()
            assert not await asyncio.to_thread(page.is_extension_connected)
            assert not server._pending

    asyncio.run(asyncio.wait_for(scenario(), 10))
