#!/usr/bin/env node
// scripts/bench-distinct.mjs — 关键对照实验：并发请求「钉在同一把 Key」vs「分散到不同账号」。
// 站点每账号 5 并发（/api/status 的 allowance.session_limit），超出后排队 → 极慢 / 被掐 / 429。
// 用法：node scripts/bench-distinct.mjs --n 8 --mode pinned|spread [--stagger 200]
// 走 node:https + keepAlive（并发握手在站点过载时会被 Connect Timeout 掐掉）。
import { readFileSync } from "node:fs";
import https from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";
import { BASE, DEFAULT_MODEL } from "../src/config.mjs";

const argv = process.argv.slice(2);
const argOf = (f, d) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : d;
};
const N = Math.max(1, Math.min(40, Number(argOf("--n", "8")) || 8));
const MODE = argOf("--mode", "spread");
const STAGGER = Math.max(0, Number(argOf("--stagger", "250")) || 0);

const AUTH = join(homedir(), ".config", "magpie", "plugin-auth.json");
const auth = JSON.parse(readFileSync(AUTH, "utf8"));
const keys = Object.entries(auth)
  .filter(([slot, v]) => (slot === "hms" || slot.startsWith("hms#")) && typeof v?.key === "string")
  .map(([, v]) => v.key);
const keyOf = (i) => (MODE === "pinned" ? keys[0] : keys[i % keys.length]);

const agent = new https.Agent({ keepAlive: true, maxSockets: Math.max(4, N), maxFreeSockets: 8 });
const u = new URL(`${BASE}/chat/completions`);

function one(i) {
  const key = keyOf(i);
  const payload = JSON.stringify({
    model: DEFAULT_MODEL,
    max_tokens: 8,
    messages: [{ role: "user", content: `distinct ${i + 1} — reply with ok` }],
  });
  const t = Date.now();
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: u.hostname,
        port: 443,
        path: u.pathname,
        method: "POST",
        agent,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          authorization: `Bearer ${key}`,
        },
        timeout: 300_000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let code = "";
          try {
            code = JSON.parse(text)?.error?.code ?? "";
          } catch {
            /* 非 JSON */
          }
          resolve({ i: i + 1, status: res.statusCode, ms: Date.now() - t, code, tail: key.slice(-4) });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => resolve({ i: i + 1, status: 0, ms: Date.now() - t, code: String(e?.code || e.message), tail: key.slice(-4) }));
    req.write(payload);
    req.end();
  });
}

const t0 = Date.now();
const pending = [];
for (let i = 0; i < N; i += 1) {
  pending.push(one(i));
  if (STAGGER) await new Promise((r) => setTimeout(r, STAGGER));
}
const rows = (await Promise.all(pending)).sort((a, b) => a.i - b.i);
for (const r of rows) {
  console.log(`#${String(r.i).padStart(2)} …${r.tail} ${String(r.status).padEnd(4)} ${String(r.ms).padStart(7)}ms ${r.code}`);
}
const by = {};
for (const r of rows) by[r.status] = (by[r.status] || 0) + 1;
const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
console.log(
  `\n${MODE}: 成功 ${by[200] || 0}/${N} · 状态 ${JSON.stringify(by)} · 墙钟 ${Date.now() - t0}ms · ` +
    `p50 ${ms[Math.floor(ms.length / 2)]}ms · max ${ms[ms.length - 1]}ms`
);
agent.destroy();
