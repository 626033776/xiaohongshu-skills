// Injected into the dedicated XHS tab. Keep the preview in this document only.
({action, id, kind, selector, feed}) => {
  const one = s => document.querySelector(s);
  const snapshot = () => JSON.stringify({
    url: location.href,
    account: one('[href*="/user/profile/"]')?.href || one('.user-name')?.textContent,
    title: one("div.d-input input")?.value,
    body: one('div.ql-editor,[role="textbox"],[contenteditable="true"]')?.innerHTML,
    media: [...document.querySelectorAll(".img-preview-area .pr,video")].map(e =>
      e.currentSrc || e.querySelector("img")?.src || e.style.backgroundImage),
    permission: one("div.permission-card-wrapper div.d-select-content")?.textContent,
    time: one(".date-picker-container input")?.value,
    switches: [...document.querySelectorAll('.d-switch input')].map(e => e.checked),
  });
  if (action === "preview") {
    if (location.origin !== "https://creator.xiaohongshu.com") return false;
    const before = snapshot(), expires = Date.now() + 15 * 60 * 1000;
    window.__xhsCheckPreview = candidate =>
      candidate === id && Date.now() < expires && snapshot() === before ? kind : null;
    return true;
  }

  let button, event;
  if (action === "comment") {
    if (location.pathname.split("/").pop() !== feed) return "wrong_target";
    button = one(selector);
  } else {
    const type = window.__xhsCheckPreview?.(id);
    if (!type) return "stale";
    if (action === "draft") {
      button = [...document.querySelectorAll("button.custom-button")]
        .find(b => b.textContent.trim() === "暂存离开");
    } else {
      button = one('xhs-publish-btn[is-publish="true"]');
      if (button) event = new CustomEvent("publish", {bubbles:true, cancelable:true});
      else if (type === "video") button = one(".publish-page-publish-btn button.bg-red");
    }
  }
  if (!button || button.disabled || button.getAttribute("submit-disabled") === "true" ||
      button.classList.contains("disabled")) return "unavailable";
  if (window.__xhsWritePending) return "busy";
  if (action !== "comment") delete window.__xhsCheckPreview;
  window.__xhsWritePending = true;
  window.__xhsReceipt = null;
  const originalOpen = XMLHttpRequest.prototype.open, originalSend = XMLHttpRequest.prototype.send;
  const originalFetch = window.fetch;
  const requests = new WeakMap();
  let active = true;
  function cleanup() {
    active = false;
    if (XMLHttpRequest.prototype.open === open) XMLHttpRequest.prototype.open = originalOpen;
    if (XMLHttpRequest.prototype.send === send) XMLHttpRequest.prototype.send = originalSend;
    if (window.fetch === fetchWrapper) window.fetch = originalFetch;
    window.__xhsWritePending = false;
  }
  function matches(method, url) {
    try {
      const u = new URL(url, location.href);
      if (!/^POST$/i.test(method) || !/(^|\.)xiaohongshu\.com$/.test(u.hostname)) return false;
      if (action === "comment") return /\/comment\/(post|reply|create)\/?$/.test(u.pathname);
      if (action === "draft") return /\/draft(\/save|\/create)?\/?$/.test(u.pathname);
      return /\/(note|notes)(\/publish|\/create)?\/?$/.test(u.pathname);
    } catch { return false; }
  }
  function observe(status, body) {
    if (!active || !body || typeof body !== "object") return;
    const data = body.data || {};
    const ref = action === "comment" ? data.comment_id || data.comment?.id || data.id :
      action === "draft" ? data.draft_id || data.id : data.note_id || body.note_id || data.id;
    const failed = status >= 400 || body.success === false ||
      (body.code != null && Number(body.code) !== 0);
    if (!failed && !(status >= 200 && status < 300 && ref &&
          (body.success === true || Number(body.code) === 0 && body.code != null))) return;
    window.__xhsReceipt = {id, failed, code:body.code, ref:String(ref || "")};
    cleanup();
  }
  function open(method, url, ...args) {
    requests.set(this, matches(method, url));
    return originalOpen.call(this, method, url, ...args);
  }
  function send(...args) {
    if (requests.get(this)) this.addEventListener("load", () => {
      try { observe(this.status, this.responseType === "json" ? this.response : JSON.parse(this.responseText)); }
      catch { /* 未确认 */ }
    }, {once:true});
    return originalSend.apply(this, args);
  }
  async function fetchWrapper(input, init) {
    const match = matches(init?.method || input?.method, input?.url || input);
    const response = await originalFetch.apply(this, arguments);
    if (match) {
      try { response.clone().json().then(body => observe(response.status, body)).catch(() => {}); }
      catch { /* 未确认 */ }
    }
    return response;
  }
  XMLHttpRequest.prototype.open = open;
  XMLHttpRequest.prototype.send = send;
  window.fetch = fetchWrapper;
  setTimeout(() => { if (active) cleanup(); }, 15000);
  if (event) button.dispatchEvent(event);
  else button.click();
  return "fired";
}
