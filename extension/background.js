/**
 * XHS Bridge - Background Service Worker
 *
 * 连接 Python bridge server（ws://localhost:9333），接收命令并执行：
 * - navigate / wait_for_load: chrome.tabs.update + onUpdated
 * - evaluate / has_element 等: chrome.scripting.executeScript (MAIN world)
 * - click / input 等 DOM 操作: 仅在请求时按需注入
 * - screenshot: chrome.tabs.captureVisibleTab
 */

importScripts("netlogger.js", "connect.js");
chrome.storage.local.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"});
netlogInit().catch(e => console.warn("[XHS NetLogger] init failed", e));

const BRIDGE_URL = "ws://localhost:9333";
let ws = null;

// 保持 service worker 存活：有开放的 WebSocket 连接时 Chrome 不会终止 SW
// 额外加 alarm 作为保底
chrome.alarms.create("keepAlive", { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener(() => {
  if (!ws || ws.readyState !== WebSocket.OPEN) connect();
});

// ───────────────────────── WebSocket ─────────────────────────

function setStatus(connected) {
  chrome.storage.session.set({ wsConnected: connected });
}

function broadcastStatus() {
  const status = { wsConnected: connected };
  chrome.runtime.sendMessage({ type: "STATUS_CHANGED", status }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "GET_STATUS") {
    sendResponse({
      success: true,
      status: { wsConnected: connected },
    });
    return true;
  }

  if (msg.type === "ANALYZE_RISK_CONTROL") {
    cmdAnalyzeRiskControl({ probeUrls: msg.probeUrls || [] })
      .then(report => sendResponse(report))
      .catch(e => sendResponse({ error: String(e.message || e) }));
    return true;
  }

  if (msg.type === "GET_404_DIAGNOSTICS") {
    chrome.storage.session.get("blockEvents", (data) => {
      sendResponse({ events: (data.blockEvents || []).map(safeBlock) });
    });
    return true;
  }

  if (msg.type === "NETLOG_GET_ALL") {
    sendResponse({ entries: netlogGetAll(), enabled: netlogIsEnabled() });
    return true;
  }
  if (msg.type === "NETLOG_CLEAR") {
    netlogClear();
    sendResponse({ ok: true });
    return true;
  }
  if (msg.type === "NETLOG_SET_ENABLED") {
    netlogSetEnabled(msg.enabled);
    sendResponse({ ok: true, enabled: netlogIsEnabled() });
    return true;
  }
  if (msg.type === "NETLOG_GET_ENABLED") {
    sendResponse({ enabled: netlogIsEnabled() });
    return true;
  }

});

// ───────────────────────── 命令路由 ─────────────────────────

async function handleCommand(msg) {
  const { method, params = {} } = msg;

  switch (method) {
    // ── 导航 ──
    case "navigate":
      return await cmdNavigate(params);

    case "wait_for_load":
      return await cmdWaitForLoad(params);

    // ── 截图 ──
    case "screenshot_element":
      return await cmdScreenshot(params);

    case "set_file_input":
      return await cmdSetFileInputViaDebugger(params);

    case "click_element":
    case "click_nth_element":
    case "click_element_by_text":
      return await cmdClickViaDebugger(method, params);

    case "press_key":
      return await cmdPressKeyViaDebugger(params);

    case "type_text":
      return await cmdTypeTextViaDebugger(params);

    // ── NetLog 风控数据 ──
    case "get_netlog":
      return { entries: netlogGetAll(), enabled: netlogIsEnabled() };

    case "get_netlog_enabled":
      return { enabled: netlogIsEnabled() };

    // ── 风控分析 ──
    case "analyze_risk_control":
      return await cmdAnalyzeRiskControl(params);

    case "get_404_diagnostics": {
      const data = await chrome.storage.session.get("blockEvents");
      return (data.blockEvents || []).map(safeBlock);
    }

    case "clear_404_diagnostics":
      await chrome.storage.session.set({ blockEvents: [] });
      return null;

    // ── 在页面主 world 执行 JS（可访问 window.__INITIAL_STATE__ 等） ──
    case "evaluate":
    case "wait_dom_stable":
    case "wait_for_selector":
    case "has_element":
    case "get_elements_count":
    case "get_element_text":
    case "get_element_attribute":
    case "get_scroll_top":
    case "get_viewport_height":
    case "get_url":
    case "get_elements_info":
    case "get_iframe_text":
      return await cmdEvaluateInMainWorld(method, params);

    // ── DOM 操作（在页面 MAIN world 执行，无需 content script 就绪） ──
    default:
      return await cmdDomInMainWorld(method, params);
  }
}

// ───────────────────────── 导航 ─────────────────────────

/**
 * 导航完成后立即在 MAIN world 检测页面是否为 404 / 风控拦截页。
 * 这是捕获导航级 404 的唯一可靠时机（fetch/XHR 拦截器看不到 browser navigation）。
 */
async function detectNavigationBlock(tabId, navigatedUrl, finalUrl) {
  const results = await chrome.scripting.executeScript({
    target: {tabId}, world: "MAIN",
    func: () => {
      if (/^\/404(?:\/|$)/.test(location.pathname)) return "redirect";
      if (/^(404|Not Found)\b/.test(document.title)) return "not_found";
      const s = window.__INITIAL_STATE__;
      if (s?.pageError || s?.forbidden || s?.noteError) return "page_error";
      const error = document.querySelector(".access-wrapper, .error-wrapper, .blocked-wrapper");
      if (error?.getBoundingClientRect().height > 0 && error.textContent.trim()) return "blocked";
      return null;
    }
  });
  const reason = results?.[0]?.result;
  if (!reason) return null;
  const event = safeBlock({
    timestamp:new Date().toISOString(), intercept_type:"navigation", method:"GET",
    url:navigatedUrl, final_url:finalUrl, diagnosis:{cause_category:reason},
  });
  await storeBlockEvent(event);
  chrome.runtime.sendMessage({type:"BLOCK_EVENT_ADDED",event}).catch(() => {});
  return event;
}

async function cmdNavigate({ url }) {
  if (!isXhsUrl(url)) throw Error("只允许小红书 HTTPS 页面");
  const tab = await getOrOpenXhsTab();

  await chrome.tabs.update(tab.id, {url});
  await waitForTabComplete(tab.id, url, 60000);

  // ── 最终落地 URL 检测：XHS 风控 302 重定向到 /404?source=原路径 ──
  const finalTab = await chrome.tabs.get(tab.id).catch(() => null);
  const finalUrl = finalTab?.url || "";
  if (/xiaohongshu\.com\/404(\?|$)/.test(finalUrl)) {
    throw new Error("笔记被拦截，请在浏览器检查页面，未自动重试");
  }

  if (await detectNavigationBlock(tab.id, url, finalUrl).catch(() => null)) {
    throw new Error("页面被拦截，请在浏览器核实");
  }

  return null;
}

async function cmdWaitForLoad({ timeout = 60000 }) {
  const tab = await getOrOpenXhsTab();
  await waitForTabComplete(tab.id, null, timeout);
  return null;
}

async function waitForTabComplete(tabId, expectedUrlPrefix, timeout) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeout;

    function listener(id, info, updatedTab) {
      if (id !== tabId) return;
      if (info.status !== "complete") return;
      if (expectedUrlPrefix && !updatedTab.url?.startsWith(expectedUrlPrefix.slice(0, 20))) return;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }

    chrome.tabs.onUpdated.addListener(listener);

    // 轮询兜底：若事件在监听前已触发
    const poll = async () => {
      if (Date.now() > deadline) {
        chrome.tabs.onUpdated.removeListener(listener);
        reject(new Error("页面加载超时"));
        return;
      }
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab && tab.status === "complete") {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
        return;
      }
      setTimeout(poll, 400);
    };
    setTimeout(poll, 600);
  });
}

// ───────────────────────── 截图 ─────────────────────────

async function cmdScreenshot() {
  const tab = await getOrOpenXhsTab();
  if (!tab.active) throw Error("专用标签页未激活，无法截图");
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  return { data: dataUrl.split(",")[1] };
}

// ───────────────────────── MAIN world JS 执行 ─────────────────────────

async function cmdEvaluateInMainWorld(method, params) {
  const tab = await getOrOpenXhsTab();
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    func: mainWorldExecutor,
    args: [method, params],
  });
  const r = results?.[0]?.result;
  if (r && typeof r === "object" && "__xhs_error" in r) {
    throw new Error(r.__xhs_error);
  }
  return r;
}

/**
 * 在页面主 world 运行，可访问 window.__INITIAL_STATE__ 等页面全局变量。
 * 注意：此函数被序列化后注入页面，不能引用外部变量。
 */
function mainWorldExecutor(method, params) {
  function poll(check, interval, timeout) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      (function tick() {
        const result = check();
        if (result !== false && result !== null && result !== undefined) {
          resolve(result);
          return;
        }
        if (Date.now() - start >= timeout) {
          reject(new Error("超时"));
          return;
        }
        setTimeout(tick, interval);
      })();
    });
  }

  switch (method) {
    case "evaluate": {
      try {
        // eslint-disable-next-line no-new-func
        return Function(`"use strict"; return (${params.expression})`)();
      } catch (e) {
        return { __xhs_error: `JS执行错误: ${e.message}` };
      }
    }

    case "has_element":
      return document.querySelector(params.selector) !== null;

    case "get_elements_count":
      return document.querySelectorAll(params.selector).length;

    case "get_element_text": {
      const el = document.querySelector(params.selector);
      return el ? el.textContent.trim() : null;
    }

    case "get_elements_info": {
      return Array.from(document.querySelectorAll(params.selector)).map(el => {
        const info = { text: el.textContent.trim() };
        if (params.attrs) for (const a of params.attrs) info[a] = el.getAttribute(a);
        return info;
      });
    }

    case "get_element_attribute": {
      const el = document.querySelector(params.selector);
      return el ? el.getAttribute(params.attr) : null;
    }

    case "get_scroll_top":
      return window.pageYOffset || document.documentElement.scrollTop || 0;

    case "get_viewport_height":
      return window.innerHeight;

    case "get_url":
      return window.location.href;

    case "wait_dom_stable": {
      const timeout = params.timeout || 10000;
      const interval = params.interval || 500;
      return new Promise((resolve) => {
        let last = -1;
        const start = Date.now();
        (function tick() {
          const size = document.body ? document.body.innerHTML.length : 0;
          if (size === last && size > 0) { resolve(null); return; }
          last = size;
          if (Date.now() - start >= timeout) { resolve(null); return; }
          setTimeout(tick, interval);
        })();
      });
    }

    case "wait_for_selector": {
      const timeout = params.timeout || 30000;
      return poll(
        () => document.querySelector(params.selector) ? true : false,
        200,
        timeout,
      ).catch(() => { throw new Error(`等待元素超时: ${params.selector}`); });
    }

    case "get_iframe_text": {
      return new Promise(resolve => {
        const iframe = document.querySelector(params.iframe_selector);
        if (!iframe) { resolve(null); return; }
        function tryRead() {
          try {
            const doc = iframe.contentDocument || iframe.contentWindow?.document;
            if (!doc || doc.readyState !== "complete") return false;
            const spans = doc.querySelectorAll(params.text_selector || ".textLayer span");
            if (spans.length === 0) return false;
            return Array.from(spans).map(s => s.textContent).join(" ");
          } catch (e) {
            return { __xhs_error: `iframe 访问失败: ${e.message}` };
          }
        }
        const timeout = params.timeout || 15000;
        const start = Date.now();
        (function tick() {
          const result = tryRead();
          if (result && result !== false) { resolve(result); return; }
          if (result?.__xhs_error) { resolve(result); return; }
          if (Date.now() - start >= timeout) { resolve(null); return; }
          setTimeout(tick, 300);
        })();
      });
    }

    default:
      return { __xhs_error: `未知 MAIN world 方法: ${method}` };
  }
}

// ───────────────────────── 工具函数 ──────────────────────────────────

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ───────────────────────── 真实鼠标点击（chrome.debugger + CDP） ──────

// 在视口绝对坐标 (x, y) 派发真实鼠标事件序列：mouseMoved（轨迹）+ mousePressed + mouseReleased。
// 真事件走渲染层，能穿透 closed shadow DOM；JS 合成事件做不到。
async function _dispatchRealClickAt(target, x, y) {
  const startX = x - 20;
  const startY = y - 45;
  const steps = 5;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: Math.round(startX + (x - startX) * t),
      y: Math.round(startY + (y - startY) * t),
      button: "none", buttons: 0, modifiers: 0,
    });
    await sleep(8);
  }

  const base = { x, y, button: "left", buttons: 1, clickCount: 1, modifiers: 0 };
  await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { ...base, type: "mousePressed" });
  await sleep(30);
  await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { ...base, type: "mouseReleased", buttons: 0 });
}

async function cmdClickViaDebugger(method, { selector, index, text }) {
  const tab = await getOrOpenXhsTab();
  const target = { tabId: tab.id };

  // 按调用方式构造元素查找表达式
  let findExpr;
  if (method === "click_nth_element") {
    findExpr = `document.querySelectorAll(${JSON.stringify(selector)})[${index}] || null`;
  } else if (method === "click_element_by_text") {
    findExpr = `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e => e.textContent.includes(${JSON.stringify(text)})) || null`;
  } else {
    findExpr = `document.querySelector(${JSON.stringify(selector)})`;
  }

  // 防御性 detach：清掉残留 attach 状态
  await chrome.debugger.detach(target).catch(() => {});
  await chrome.debugger.attach(target, "1.3");
  try {
    // 先滚动元素到视口中心，再取坐标
    const evalResult = await chrome.debugger.sendCommand(target, "Runtime.evaluate", {
      expression: `(() => {
        const el = ${findExpr};
        if (!el) return null;
        el.scrollIntoView({ block: "center", behavior: "instant" });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`,
      returnByValue: true,
    });

    const pos = evalResult?.result?.value;
    if (!pos) throw new Error(`元素不存在: ${JSON.stringify({ selector, index, text })}`);

    await _dispatchRealClickAt(target, pos.x, pos.y);
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
  return null;
}

// ─────── 真实键盘（chrome.debugger + CDP Input.dispatchKeyEvent） ──────

async function cmdPressKeyViaDebugger({ key }) {
  const tab = await getOrOpenXhsTab();

  // 检查当前焦点是否在 contenteditable
  const ceResult = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    func: () => document.activeElement?.isContentEditable ?? false,
  });
  const inCE = ceResult?.[0]?.result;

  if (inCE) {
    // contenteditable: execCommand 产生 isTrusted input 事件
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: (k) => {
        if (k === "Enter") {
          document.execCommand("insertParagraph", false, null);
        } else if (k === "ArrowDown") {
          const active = document.activeElement;
          const sel = window.getSelection();
          if (sel && active.childNodes.length) {
            sel.selectAllChildren(active);
            sel.collapseToEnd();
          }
        } else if (k === "Backspace") {
          document.execCommand("delete", false, null);
        }
      },
      args: [key],
    });
    return null;
  }

  // 非 contenteditable: debugger Input.dispatchKeyEvent（isTrusted: true）
  const KEY_MAP = {
    Enter:      { key: "Enter",      code: "Enter",      windowsVirtualKeyCode: 13 },
    Tab:        { key: "Tab",        code: "Tab",        windowsVirtualKeyCode: 9  },
    Backspace:  { key: "Backspace",  code: "Backspace",  windowsVirtualKeyCode: 8  },
    Delete:     { key: "Delete",     code: "Delete",     windowsVirtualKeyCode: 46 },
    Escape:     { key: "Escape",     code: "Escape",     windowsVirtualKeyCode: 27 },
    ArrowDown:  { key: "ArrowDown",  code: "ArrowDown",  windowsVirtualKeyCode: 40 },
    ArrowUp:    { key: "ArrowUp",    code: "ArrowUp",    windowsVirtualKeyCode: 38 },
    ArrowLeft:  { key: "ArrowLeft",  code: "ArrowLeft",  windowsVirtualKeyCode: 37 },
    ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
    Space:      { key: " ",          code: "Space",      windowsVirtualKeyCode: 32 },
  };
  const info = KEY_MAP[key] || { key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: key.charCodeAt(0) };

  const target = { tabId: tab.id };
  await chrome.debugger.attach(target, "1.3");
  try {
    const base = { modifiers: 0, ...info };
    await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", { ...base, type: "keyDown" });
    await sleep(30);
    await chrome.debugger.sendCommand(target, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
  return null;
}

// ─────── 真实文字输入（chrome.debugger + CDP Input.insertText） ──────

async function cmdTypeTextViaDebugger({ text, delayMs = 50 }) {
  const tab = await getOrOpenXhsTab();

  // 检查当前焦点是否在 contenteditable
  const ceResult = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    func: () => document.activeElement?.isContentEditable ?? false,
  });
  const inCE = ceResult?.[0]?.result;

  if (inCE) {
    // contenteditable: 逐字 execCommand("insertText")，单次 executeScript 避免 IPC 开销
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: async (chars, delay) => {
        function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
        for (const char of chars) {
          document.execCommand("insertText", false, char);
          await sleep(delay);
        }
      },
      args: [[...text], delayMs],
    });
    return null;
  }

  // 非 contenteditable: 逐字 Input.insertText（isTrusted: true）
  const target = { tabId: tab.id };
  await chrome.debugger.attach(target, "1.3");
  try {
    for (const char of text) {
      await chrome.debugger.sendCommand(target, "Input.insertText", { text: char });
      await sleep(delayMs);
    }
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
  return null;
}

// ───────────────────────── 文件上传（chrome.debugger + CDP） ─────────

async function cmdSetFileInputViaDebugger({ selector, files }) {
  const tab = await getOrOpenXhsTab();
  const target = { tabId: tab.id };

  await chrome.debugger.attach(target, "1.3");
  try {
    const { root } = await chrome.debugger.sendCommand(target, "DOM.getDocument", { depth: 0 });
    const { nodeId } = await chrome.debugger.sendCommand(target, "DOM.querySelector", {
      nodeId: root.nodeId,
      selector,
    });
    if (!nodeId) throw new Error(`文件输入框不存在: ${selector}`);
    await chrome.debugger.sendCommand(target, "DOM.setFileInputFiles", {
      nodeId,
      files,  // 本地文件路径数组，由 Python 侧提供
    });
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
  return null;
}

// ───────────────────────── DOM 操作（MAIN world） ────────────────────

async function cmdDomInMainWorld(method, params) {
  const tab = await getOrOpenXhsTab();
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    func: domExecutor,
    args: [method, params],
  });
  const r = results?.[0]?.result;
  if (r && typeof r === "object" && "__xhs_error" in r) {
    throw new Error(r.__xhs_error);
  }
  return r ?? null;
}

/**
 * DOM 操作执行器，在页面 MAIN world 运行。
 * 不能引用外部变量，所有逻辑自包含。
 */
function domExecutor(method, params) {
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  function requireEl(selector) {
    const el = document.querySelector(selector);
    if (!el) return { __xhs_error: `元素不存在: ${selector}` };
    return el;
  }

  switch (method) {
    case "input_text": {
      const el = requireEl(params.selector);
      if (el.__xhs_error) return el;
      el.focus();
      el.value = params.text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return null;
    }

    case "input_content_editable": {
      return new Promise(async (resolve) => {
        const el = document.querySelector(params.selector);
        if (!el) { resolve({ __xhs_error: `元素不存在: ${params.selector}` }); return; }
        el.focus();
        document.execCommand("selectAll", false, null);
        document.execCommand("delete", false, null);
        await sleep(80);
        const lines = params.text.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (lines[i]) document.execCommand("insertText", false, lines[i]);
          if (i < lines.length - 1) {
            // insertParagraph 才能在 contenteditable 里真正插入换行
            document.execCommand("insertParagraph", false, null);
            await sleep(30);
          }
        }
        resolve(null);
      });
    }

    case "set_file_input": {
      return new Promise((resolve) => {
        const el = document.querySelector(params.selector);
        if (!el) { resolve({ __xhs_error: `文件输入框不存在: ${params.selector}` }); return; }

        function makeFiles() {
          const dt = new DataTransfer();
          for (const f of params.files) {
            const bytes = Uint8Array.from(atob(f.data), c => c.charCodeAt(0));
            dt.items.add(new File([bytes], f.name, { type: f.type }));
          }
          return dt;
        }

        // 方法1: 覆盖 files 属性 + change 事件（标准 file input）
        try {
          const dt = makeFiles();
          Object.defineProperty(el, "files", { value: dt.files, configurable: true, writable: true });
          el.dispatchEvent(new Event("change", { bubbles: true }));
          el.dispatchEvent(new Event("input", { bubbles: true }));
        } catch (e) {}

        // 方法2: drag-drop 到上传区域（XHS 主要监听 drop 事件）
        const dropTarget =
          el.closest('[class*="upload"]') ||
          el.closest('[class*="Upload"]') ||
          el.parentElement;
        if (dropTarget) {
          try {
            const dt2 = makeFiles();
            dropTarget.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt2 }));
            dropTarget.dispatchEvent(new DragEvent("dragover",  { bubbles: true, cancelable: true, dataTransfer: dt2 }));
            dropTarget.dispatchEvent(new DragEvent("drop",      { bubbles: true, cancelable: true, dataTransfer: dt2 }));
          } catch (e) {}
        }

        resolve(null);
      });
    }

    case "scroll_by":
      window.scrollBy(params.x || 0, params.y || 0); return null;
    case "scroll_to":
      window.scrollTo(params.x || 0, params.y || 0); return null;
    case "scroll_to_bottom":
      window.scrollTo(0, document.body.scrollHeight); return null;

    case "scroll_element_into_view": {
      const el = document.querySelector(params.selector);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
      return null;
    }
    case "scroll_nth_element_into_view": {
      const els = document.querySelectorAll(params.selector);
      if (els[params.index]) els[params.index].scrollIntoView({ behavior: "smooth", block: "center" });
      return null;
    }

    case "dispatch_wheel_event": {
      const target = document.querySelector(".note-scroller") ||
        document.querySelector(".interaction-container") || document.documentElement;
      target.dispatchEvent(new WheelEvent("wheel", { deltaY: params.deltaY || 0, deltaMode: 0, bubbles: true, cancelable: true }));
      return null;
    }

    case "mouse_move":
      document.dispatchEvent(new MouseEvent("mousemove", { clientX: params.x, clientY: params.y, bubbles: true }));
      return null;

    case "mouse_click": {
      const el = document.elementFromPoint(params.x, params.y);
      if (el) {
        ["mousedown", "mouseup", "click"].forEach(t =>
          el.dispatchEvent(new MouseEvent(t, { clientX: params.x, clientY: params.y, bubbles: true }))
        );
      }
      return null;
    }

    case "remove_element": {
      const el = document.querySelector(params.selector);
      if (el) el.remove();
      return null;
    }

    case "hover_element": {
      const el = document.querySelector(params.selector);
      if (el) {
        const rect = el.getBoundingClientRect();
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
        el.dispatchEvent(new MouseEvent("mouseover", { clientX: x, clientY: y, bubbles: true }));
        el.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: y, bubbles: true }));
      }
      return null;
    }

    case "select_all_text": {
      const el = document.querySelector(params.selector);
      if (el) { el.focus(); if (el.select) el.select(); else document.execCommand("selectAll"); }
      return null;
    }

    default:
      return { __xhs_error: `未知 DOM 命令: ${method}` };
  }
}

// ─── 302→/404 真实触发机制观测器 ─────────────────────────────────────────────
//
// 使用 webRequest API，在浏览器跟随 302 之前捕获原始 HTTP 上下文。
// 这是唯一能看到服务端判断依据的方法：
//   Phase 1  onBeforeSendHeaders — 记录发出去的请求头（含 Cookie、Sec-Fetch-* 等）
//   Phase 2  onHeadersReceived   — 检测 302 响应，Location → /404 时触发分析
//
// 两阶段用 requestId 关联，因此能完整重建"XHS 收到什么请求 → 决定 302"的因果链。

chrome.webRequest.onHeadersReceived.addListener(details => {
  if (![301,302].includes(details.statusCode)) return;
  const location = details.responseHeaders?.find(h => h.name.toLowerCase() === "location")?.value;
  if (!location || !safePath(location).startsWith("/404")) return;
  const event = safeBlock({
    timestamp:new Date().toISOString(), intercept_type:"webRequest_302",
    url:details.url, final_url:location, status:details.statusCode, method:details.method,
    diagnosis:{cause_category:"redirect"},
  });
  storeBlockEvent(event).catch(() => {});
  chrome.runtime.sendMessage({type:"BLOCK_EVENT_ADDED", event}).catch(() => {});
}, {urls:["https://*.xiaohongshu.com/*"]}, ["responseHeaders"]);

const MAX_BLOCK_EVENTS = 50;

function safeBlock(event) {
  return {
    timestamp: event.timestamp, intercept_type: event.intercept_type,
    method: event.method, status: event.status,
    url: safePath(event.url), final_url: safePath(event.final_url),
    diagnosis: {
      cause_category: event.diagnosis?.cause_category,
      root_cause: event.diagnosis?.cause_category || "页面不可访问",
    },
  };
}

async function storeBlockEvent(event) {
  event = safeBlock(event);
  const data = await chrome.storage.session.get("blockEvents");
  const events = (data.blockEvents || []).map(safeBlock);
  events.unshift(event);                        // 最新的在前
  if (events.length > MAX_BLOCK_EVENTS) events.length = MAX_BLOCK_EVENTS;
  await chrome.storage.session.set({ blockEvents: events });
}

// ───────────────────────── 风控分析 ─────────────────────────

async function cmdAnalyzeRiskControl({ probeUrls = [] } = {}) {
  const tab = await getOrOpenXhsTab();
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    func: riskControlAnalyzer,
    args: [probeUrls],
  });
  return results?.[0]?.result ?? null;
}

/**
 * 在页面 MAIN world 执行风控分析。
 * 必须完全自包含，不可引用任何外部变量。
 */
async function riskControlAnalyzer(extraProbeUrls) {
  const report = {
    timestamp: new Date().toISOString(),
    fingerprints: {},
    page_state: {},
    api_probes: {},
    risk_level: "safe",
    issues: [],
  };

  // ── 1. 自动化指纹检测 ─────────────────────────────────────────
  const fp = report.fingerprints;

  fp.webdriver = navigator.webdriver;
  fp.plugins_count = navigator.plugins.length;
  fp.languages = Array.from(navigator.languages || []);
  fp.user_agent = navigator.userAgent;
  fp.is_headless_ua = /HeadlessChrome|Electron\/|PhantomJS/.test(navigator.userAgent);
  fp.outer_width = window.outerWidth;
  fp.outer_height = window.outerHeight;
  fp.screen_width = screen.width;
  fp.screen_height = screen.height;
  fp.color_depth = screen.colorDepth;
  fp.device_memory = navigator.deviceMemory;
  fp.hardware_concurrency = navigator.hardwareConcurrency;
  fp.platform = navigator.platform;
  fp.chrome_exists = typeof window.chrome !== "undefined";
  fp.chrome_runtime = !!(window.chrome && window.chrome.runtime);
  fp.visibility_state = document.visibilityState;
  fp.document_hidden = document.hidden;

  // 权限探测（无头浏览器 notifications 默认 denied）
  try {
    const perm = await navigator.permissions.query({ name: "notifications" });
    fp.notifications_permission = perm.state;
  } catch (_) {
    fp.notifications_permission = "error";
  }

  // WebGL 软件渲染检测（SwiftShader = 无头特征）
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
    if (gl) {
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      if (dbg) {
        fp.webgl_vendor   = gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL);
        fp.webgl_renderer = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL);
        fp.webgl_is_swiftshader = /SwiftShader|llvmpipe|softpipe/i.test(fp.webgl_renderer || "");
      }
    }
  } catch (_) {}

  // ── 2. 页面状态 / XHS 专项检测 ───────────────────────────────
  const ps = report.page_state;

  ps.current_url = window.location.href;
  ps.page_title  = document.title;

  try {
    const state = window.__INITIAL_STATE__;
    if (state) {
      ps.has_initial_state = true;
      ps.user_logged_in    = !!(state?.user?.userInfo?.userId || state?.login?.userInfo?.userId);
      const riskKeys = ["riskControl", "blockReason", "needVerification", "forbidden"];
      ps.state_risk_keys   = riskKeys.filter(k => k in state);
    } else {
      ps.has_initial_state = false;
    }
  } catch (_) {
    ps.has_initial_state = false;
  }

  ps.has_captcha_modal  = !!(
    document.querySelector('[class*="captcha"]') ||
    document.querySelector('[class*="verify-modal"]') ||
    document.querySelector("#captcha-container")
  );
  ps.page_is_404        = document.title.includes("404") ||
    !!(document.querySelector('[class*="not-found"]') || document.querySelector('[class*="error-page"]'));
  ps.page_has_risk_block = !!(
    document.querySelector('[class*="risk-block"]') ||
    document.querySelector('[class*="forbidden-page"]')
  );

  // 扫描当前页面已有的 API 请求失败记录（Chrome 109+ 支持 responseStatus）
  const resFailed = [];
  for (const r of performance.getEntriesByType("resource")) {
    if (r.name.includes("xiaohongshu.com") && r.name.includes("/api/")) {
      const s = r.responseStatus;
      if (s && (s === 404 || s === 461 || s === 403 || s === 999)) {
        resFailed.push({ url: r.name, status: s });
      }
    }
  }
  ps.api_failures_on_page = resFailed;

  // ── 3. 实时 API 探测 ─────────────────────────────────────────
  const defaultProbes = [
    {
      key: "/api/sns/web/v1/search/complete",
      url: "https://www.xiaohongshu.com/api/sns/web/v1/search/complete?keyword=test",
      method: "GET",
    },
    {
      key: "/api/sns/web/v1/homefeed",
      url: "https://www.xiaohongshu.com/api/sns/web/v1/homefeed",
      method: "POST",
      body: JSON.stringify({ cursor_score: "", num: 1, refresh_type: 1, note_index: 1 }),
    },
    {
      key: "/api/sns/web/v2/user/me",
      url: "https://www.xiaohongshu.com/api/sns/web/v2/user/me",
      method: "GET",
    },
  ];

  const probes = [
    ...defaultProbes,
    ...extraProbeUrls.map(u => ({ key: u, url: u, method: "GET" })),
  ];

  for (const probe of probes) {
    try {
      const opts = { method: probe.method, credentials: "include" };
      if (probe.body) {
        opts.body = probe.body;
        opts.headers = { "Content-Type": "application/json" };
      }
      const resp = await fetch(probe.url, opts);
      let body = null;
      try { body = await resp.json(); } catch (_) {}
      report.api_probes[probe.key] = {
        status: resp.status,
        ok: resp.ok,
        xhs_code: body?.code ?? null,
        xhs_msg:  body?.msg  || body?.message || null,
        // 404/461(XHS风控)/999(系统封锁) 均为被拦截信号
        risk_blocked: resp.status === 404 || resp.status === 461 || resp.status === 999,
      };
    } catch (e) {
      report.api_probes[probe.key] = { error: String(e.message || e) };
    }
  }

  // ── 4. 汇总风险等级 ──────────────────────────────────────────
  const issues = [];

  if (fp.webdriver === true)
    issues.push({ level: "high", msg: "navigator.webdriver = true，自动化特征已暴露" });
  if (fp.plugins_count === 0)
    issues.push({ level: "medium", msg: "navigator.plugins 为空（自动化/无扩展环境）" });
  if (fp.is_headless_ua)
    issues.push({ level: "high", msg: `User-Agent 含自动化标志: ${fp.user_agent}` });
  if (fp.outer_width === 0 || fp.outer_height === 0)
    issues.push({ level: "medium", msg: `outerWidth/outerHeight = ${fp.outer_width}x${fp.outer_height}，疑似无头模式` });
  if (fp.webgl_is_swiftshader)
    issues.push({ level: "high", msg: `WebGL 软件渲染: ${fp.webgl_renderer}（无头特征）` });
  if (fp.notifications_permission === "denied")
    issues.push({ level: "low", msg: "通知权限被拒绝（无头浏览器常见特征）" });
  if (fp.visibility_state !== "visible")
    issues.push({ level: "medium", msg: `document.visibilityState = "${fp.visibility_state}"（visibilityState 伪装失效）` });
  if (ps.has_captcha_modal)
    issues.push({ level: "high", msg: "检测到页面验证码/人机验证弹窗" });
  if (ps.page_is_404)
    issues.push({ level: "high", msg: "当前页面为 404 错误页（风控拦截跳转）" });
  if (ps.page_has_risk_block)
    issues.push({ level: "high", msg: "检测到风控封锁页面元素" });
  if (ps.api_failures_on_page.length > 0)
    issues.push({ level: "medium", msg: `页面已有 ${ps.api_failures_on_page.length} 个 API 请求被风控拦截` });
  if (ps.state_risk_keys && ps.state_risk_keys.length > 0)
    issues.push({ level: "high", msg: `__INITIAL_STATE__ 含风控字段: ${ps.state_risk_keys.join(", ")}` });

  for (const [key, probe] of Object.entries(report.api_probes)) {
    if (probe.risk_blocked)
      issues.push({ level: "high", msg: `API ${key} 返回风控状态码 ${probe.status}` });
    else if (probe.xhs_code === 300012 || probe.xhs_code === -9001)
      issues.push({ level: "high", msg: `API ${key} 返回封号/风控码 ${probe.xhs_code}: ${probe.xhs_msg}` });
    else if (probe.xhs_code === -1)
      issues.push({ level: "medium", msg: `API ${key} 返回系统繁忙 (-1): ${probe.xhs_msg}` });
  }

  report.issues = issues;
  const high = issues.filter(i => i.level === "high").length;
  const med  = issues.filter(i => i.level === "medium").length;
  if (high >= 2)       report.risk_level = "high";
  else if (high >= 1 || med >= 2) report.risk_level = "medium";
  else if (med >= 1 || issues.length > 0) report.risk_level = "low";
  else                 report.risk_level = "safe";

  return report;
}

// ───────────────────────── Tab 管理 ─────────────────────────

function isXhsUrl(url) {
  try {
    return ["https://www.xiaohongshu.com", "https://xiaohongshu.com",
            "https://creator.xiaohongshu.com"].includes(new URL(url).origin);
  } catch { return false; }
}

let opening;
async function getOrOpenXhsTab() {
  // 使用专用标签页，避免覆盖其他标签页中的草稿。
  if (!opening) opening = (async () => {
    const {workTab} = await chrome.storage.session.get("workTab");
    const existing = workTab && await chrome.tabs.get(workTab).catch(() => null);
    if (existing && isXhsUrl(existing.url)) return existing;
    const tab = await chrome.tabs.create({url: "https://www.xiaohongshu.com/explore"});
    await waitForTabComplete(tab.id, null, 30000);
    await chrome.storage.session.set({workTab: tab.id});
    return await chrome.tabs.get(tab.id);
  })().finally(() => { opening = null; });
  return opening;
}

// ───────────────────────── 启动 ─────────────────────────

connect();
