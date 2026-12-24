// 双向验证配对密钥。认证完成前不执行任何浏览器指令。
const enc = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("");
const unhex = value => Uint8Array.from(value.match(/../g), x => parseInt(x, 16));
const validHex = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

async function bridgeHandshake(secret, client, response) {
  if (!validHex(response.nonce) || !validHex(response.proof)) throw Error("Invalid challenge");
  const key = await crypto.subtle.importKey("raw", enc.encode(secret),
    {name: "HMAC", hash: "SHA-256"}, false, ["sign", "verify"]);
  const data = side => enc.encode(`xhs-v1:${side}:extension:${client}:${response.nonce}`);
  if (!await crypto.subtle.verify("HMAC", key, unhex(response.proof), data("server"))) {
    throw Error("Bridge identity mismatch");
  }
  return hex(await crypto.subtle.sign("HMAC", key, data("client")));
}

let connected = false;
async function connect() {
  const {pairKey} = await chrome.storage.local.get("pairKey");
  if (!validHex(pairKey) || (ws && ws.readyState < WebSocket.CLOSING)) return;
  const socket = ws = new WebSocket(BRIDGE_URL);
  const client = hex(crypto.getRandomValues(new Uint8Array(32)));
  let stage = "challenge";
  const timer = setTimeout(() => socket.close(), 10000);
  socket.onopen = () => socket.send(JSON.stringify({role:"extension", nonce:client}));
  socket.onmessage = async ({data}) => {
    if (ws !== socket) return;
    try {
      const msg = JSON.parse(data);
      if (stage === "challenge") {
        stage = "verifying";
        const proof = await bridgeHandshake(pairKey, client, msg);
        stage = "ready";
        socket.send(JSON.stringify({proof}));
      } else if (stage === "ready" && msg.ready === true) {
        clearTimeout(timer);
        stage = "authenticated";
        connected = true;
        setStatus(true);
        broadcastStatus();
      } else if (stage === "authenticated" && msg.id) {
        try {
          const result = await handleCommand(msg);
          socket.send(JSON.stringify({id:msg.id, result:result ?? null}));
        } catch (err) {
          socket.send(JSON.stringify({id:msg.id, error:String(err.message || err)}));
        }
      } else socket.close();
    } catch { socket.close(); }
  };
  socket.onclose = () => {
    clearTimeout(timer);
    if (ws !== socket) return;
    connected = false;
    setStatus(false);
    broadcastStatus();
    setTimeout(connect, 3000);
  };
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.pairKey) return;
  connected = false;
  if (ws) ws.close();
  ws = null;
  broadcastStatus();
  connect();
});
