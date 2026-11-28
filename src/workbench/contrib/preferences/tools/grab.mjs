// Pause inside SettingsEditor2.layout (anchor 'narrow-width'), stash `this` as globalThis.__se.
import { conn } from "./cdp.mjs";
const c = await conn(process.argv[2]);
const scripts = [];
c.ws = null;
const origSend = c.send;
// collect scriptParsed via raw listener
const t = (await (await fetch(`http://127.0.0.1:${process.argv[2]}/json`)).json()).find(x => x.type === "page");
const ws = new WebSocket(t.webSocketDebuggerUrl);
await new Promise(r => ws.onopen = r);
let id = 0; const pend = new Map(); let pausedResolve; const paused = new Promise(r => pausedResolve = r);
ws.onmessage = m => {
  const d = JSON.parse(m.data);
  if (d.method === "Debugger.scriptParsed") scripts.push(d.params);
  if (d.method === "Debugger.paused") pausedResolve(d.params);
  if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.rej(new Error(JSON.stringify(d.error))) : p.res(d.result); }
};
const send = (method, params = {}) => new Promise((res, rej) => { const n = ++id; pend.set(n, { res, rej }); ws.send(JSON.stringify({ id: n, method, params })); });
await send("Debugger.enable");
await new Promise(r => setTimeout(r, 1500));
const wb = scripts.filter(s => /workbench\.desktop\.main\.js/.test(s.url));
console.log("scripts", scripts.length, wb.map(s => s.url));
const s = wb[0];
const { scriptSource } = await send("Debugger.getScriptSource", { scriptId: s.scriptId });
const idx = scriptSource.indexOf('"narrow-width"');
console.log("idx", idx);
const before = scriptSource.slice(0, idx);
const line = before.split("\n").length - 1;
const col = idx - (before.lastIndexOf("\n") + 1);
const bp = await send("Debugger.setBreakpoint", { location: { scriptId: s.scriptId, lineNumber: line, columnNumber: col } });
console.log("bp", JSON.stringify(bp));
// trigger layout by resizing
const clickP = send("Runtime.evaluate", { expression: "setTimeout(()=>document.querySelector('.modal-editor-part .codicon-screen-full, .modal-editor-part .codicon-screen-normal').click(),50), 1" });
const p = await Promise.race([paused, new Promise(r => setTimeout(() => r(null), 8000))]);
if (!p) { console.log("no pause"); process.exit(1); }
const fr = p.callFrames[0];
const r = await send("Debugger.evaluateOnCallFrame", { callFrameId: fr.callFrameId, expression: "globalThis.__se=this, Object.keys(this).join(',')", returnByValue: true });
console.log(JSON.stringify(r.result.value).slice(0, 2000));
await send("Debugger.removeBreakpoint", { breakpointId: bp.breakpointId });
await send("Debugger.resume");

await send("Debugger.disable");
ws.close(); c.close();
