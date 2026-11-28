// Minimal Chrome DevTools Protocol client (Node's global WebSocket), used by the
// end-to-end tests to drive the running Electron app: evaluate, type, press keys,
// click and take screenshots. No dependencies.
import { writeFileSync } from "node:fs";

export async function connect(port, match = () => true) {
  let pages = [];
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      pages = pages.filter((p) => p.type === "page" && match(p));
      if (pages.length) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!pages.length) throw new Error(`no page on port ${port}`);
  const ws = new WebSocket(pages[0].webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const pending = new Map();
  const listeners = [];
  ws.onmessage = (msg) => {
    const data = JSON.parse(msg.data);
    if (data.id && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) reject(new Error(JSON.stringify(data.error)));
      else resolve(data.result);
    } else if (data.method) {
      for (const l of listeners) l(data);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const n = ++id;
      pending.set(n, { resolve, reject });
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  const client = {
    send,
    on: (fn) => listeners.push(fn),
    close: () => ws.close(),
    async eval(expression) {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    async waitFor(expression, timeout = 10000) {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        try {
          if (await client.eval(expression)) return true;
        } catch {}
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`timed out waiting for: ${expression}`);
    },
    async type(text) {
      await send("Input.insertText", { text });
    },
    async key(key, modifiers = 0, code) {
      const info = keyInfo(key);
      const base = { key: info.key, code: code ?? info.code, windowsVirtualKeyCode: info.keyCode, modifiers };
      await send("Input.dispatchKeyEvent", { type: info.text && !modifiers ? "keyDown" : "rawKeyDown", text: modifiers ? undefined : info.text, ...base });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    },
    async click(x, y, clickCount = 1, button = "left") {
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount });
    },
    async clickSelector(selector, clickCount = 1, button = "left") {
      const box = await client.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
      if (!box) throw new Error(`no element ${selector}`);
      await client.click(box[0], box[1], clickCount, button);
    },
    async screenshot(path) {
      const r = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(path, Buffer.from(r.data, "base64"));
      return path;
    },
  };
  await send("Runtime.enable");
  await send("Page.enable");
  return client;
}

export const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

function keyInfo(key) {
  const named = {
    Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
    Escape: { key: "Escape", code: "Escape", keyCode: 27 },
    Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
    Tab: { key: "Tab", code: "Tab", keyCode: 9 },
    ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
    ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
    ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
    ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
    F1: { key: "F1", code: "F1", keyCode: 112 },
    F2: { key: "F2", code: "F2", keyCode: 113 },
    Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  };
  if (named[key]) return named[key];
  if (key.length === 1) {
    const upper = key.toUpperCase();
    const isLetter = /[a-z]/i.test(key);
    const isDigit = /[0-9]/.test(key);
    const punct = { "`": ["Backquote", 192], ",": ["Comma", 188], ".": ["Period", 190], "/": ["Slash", 191], "\\": ["Backslash", 220], "=": ["Equal", 187], "-": ["Minus", 189], "[": ["BracketLeft", 219], "]": ["BracketRight", 221], ";": ["Semicolon", 186], "'": ["Quote", 222], " ": ["Space", 32] };
    if (isLetter) return { key, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: key };
    if (isDigit) return { key, code: `Digit${key}`, keyCode: key.charCodeAt(0), text: key };
    if (punct[key]) return { key, code: punct[key][0], keyCode: punct[key][1], text: key };
  }
  return { key, code: key, keyCode: 0 };
}
