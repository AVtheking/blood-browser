import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
const home = os.homedir(),
  blood =
    process.env.BLOOD_BROWSER ||
    path.join(home, "source-build/bin/blood-browser"),
  chrome =
    process.env.CHROMIUM ||
    path.join(
      home,
      ".cache/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-linux64/chrome-headless-shell",
    );
const out =
    process.env.COMPAT_OUT ||
    path.join("research", "out", `compat-${Date.now()}.jsonl`),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function wav() {
  const b = Buffer.alloc(8044);
  b.write("RIFF", 0);
  b.writeUInt32LE(8036, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(16000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(8000, 40);
  return b;
}
const WAV = wav();
const server = http.createServer((q, s) => {
  if (q.url === "/sw.js") {
    s.writeHead(200, { "Content-Type": "application/javascript" });
    return s.end("self.addEventListener('install',()=>self.skipWaiting())");
  }
  if (q.url === "/tone.wav") {
    s.writeHead(200, {
      "Content-Type": "audio/wav",
      "Content-Length": WAV.length,
    });
    return s.end(WAV);
  }
  if (q.url === "/bad.wav") {
    s.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": 20 });
    return s.end(WAV.subarray(0, 20));
  }
  if (q.url === "/missing.wav") {
    s.writeHead(404);
    return s.end();
  }
  s.writeHead(200, { "Content-Type": "text/html" });
  s.end("<!doctype html><title>compat</title>");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;
const cases = {
  wav: `await new Promise((resolve,reject)=>{let a=new Audio('/tone.wav'),t=setTimeout(()=>reject(Error('timeout')),4000);a.onloadedmetadata=()=>{clearTimeout(t);a.duration===0.5?resolve():reject(Error('duration '+a.duration))};a.onerror=()=>{clearTimeout(t);reject(Error('good error'))};a.load()})`,
  bad: `await new Promise((resolve,reject)=>{let a=new Audio('/bad.wav'),t=setTimeout(()=>reject(Error('timeout')),4000);a.onerror=()=>{clearTimeout(t);resolve()};a.onloadedmetadata=()=>reject(Error('metadata'));a.load()})`,
  missing: `await new Promise((resolve,reject)=>{let a=new Audio('/missing.wav'),t=setTimeout(()=>reject(Error('timeout')),4000);a.onerror=()=>{clearTimeout(t);resolve()};a.onloadedmetadata=()=>reject(Error('metadata'));a.load()})`,
};

async function launch() {
  const p = spawn(blood, ["serve", "--cdp", "--port", "0"], {
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(Error("CDP startup timeout")), 7000);
    const fail = (error) => {
      clearTimeout(timer);
      try {
        process.kill(-p.pid, "SIGKILL");
      } catch {}
      reject(error);
    };
    p.once("error", fail);
    p.once("exit", (code) => fail(Error(`CDP exited ${code}`)));
    p.stderr.on("data", (chunk) => {
      const match = String(chunk).match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ p, ws: match[1] });
      }
    });
  });
}
async function run(code) {
  let e, ws;
  try {
    e = await launch();
    ws = new WebSocket(e.ws);
    await new Promise((r) => (ws.onopen = r));
    let id = 0,
      pending = new Map();
    ws.onmessage = (x) => {
      let d = JSON.parse(x.data);
      if (d.id && pending.has(d.id)) {
        let q = pending.get(d.id);
        pending.delete(d.id);
        d.error ? q.reject(Error(d.error.message)) : q.resolve(d.result);
      }
    };
    let send = (m, p = {}, s) =>
      new Promise((resolve, reject) => {
        let i = ++id,
          t = setTimeout(() => {
            pending.delete(i);
            reject(Error(`timeout ${m}`));
          }, 7000);
        pending.set(i, {
          resolve: (x) => {
            clearTimeout(t);
            resolve(x);
          },
          reject: (x) => {
            clearTimeout(t);
            reject(x);
          },
        });
        ws.send(
          JSON.stringify({
            id: i,
            method: m,
            params: p,
            ...(s ? { sessionId: s } : {}),
          }),
        );
      });
    let t = await send("Target.createTarget", { url: origin }),
      a = await send("Target.attachToTarget", {
        targetId: t.targetId,
        flatten: true,
      }),
      call = (m, p = {}) => send(m, p, a.sessionId);
    await call("Runtime.enable");
    await call("Page.navigate", { url: origin });
    await sleep(100);
    let r = await call("Runtime.evaluate", {
      expression: `(async()=>{try{${code};return {ok:true}}catch(e){return {ok:false,error:String(e)}}})()`,
      awaitPromise: true,
      returnByValue: true,
    });
    let v = r.result?.value;
    if (r.exceptionDetails)
      return { ok: false, error: r.exceptionDetails.text || "exception" };
    return v?.ok
      ? { ok: true }
      : { ok: false, error: v?.error || r.result?.description || "false" };
  } catch (x) {
    return { ok: false, error: String(x.message || x) };
  } finally {
    try {
      ws?.close();
    } catch {}
    try {
      if (e?.p?.pid) process.kill(-e.p.pid, "SIGKILL");
    } catch {}
  }
}
let rows = [];
for (let pass = 0; pass < 2; pass++)
  for (let [n, code] of Object.entries(cases))
    for (let engine of ["blood"]) {
      let r = await run(code);
      rows.push({ pass, case: n, engine, ...r });
      console.log(pass, engine, n, r.ok, r.error || "");
    }
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, rows.map(JSON.stringify).join("\n") + "\n", {
  flag: "wx",
});
server.close();
if (rows.some((r) => !r.ok)) process.exitCode = 1;
