#!/usr/bin/env node
// Live verification against real provider APIs through a STILL-shaped
// bridge (domain allowlist enforced from index.json, manual redirects,
// headers.get/text()/json() response shape, per-request timeout).
// This proves the JS contract + native URL shapes only — NOT Android
// playback (that needs STILL/Media3/libmpv on device).
//
// Usage:
//   node scripts/live-check.mjs miruro "Naruto" 20 1 sub
//   node scripts/live-check.mjs anikoto "Frieren: Beyond Journey's End" 154587 1 sub
// Exit 0 = native streams found; 10 = provider unreachable/empty (blocked).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [which, title, anilistIdRaw, epRaw, audioRaw] = process.argv.slice(2);
if (!which || !title) {
  console.error("usage: live-check.mjs <miruro|anikoto|anikage> <title> [anilistId] [episode] [sub|dub]");
  process.exit(2);
}
const extensionId = { miruro: "still.miruro", anikoto: "still.anikoto", anikage: "still.anikage" }[which];
if (!extensionId) { console.error("unknown provider " + which); process.exit(2); }

const index = JSON.parse(readFileSync(join(root, "index.json"), "utf8"));
const manifest = (index.extensions || []).find((e) => e.id === extensionId);
const domains = (manifest && manifest.network_permissions.domains) || [];
function domainAllowed(host) {
  return domains.some((d) => d === host ||
    (d.startsWith("*.") && host.endsWith(d.slice(1)) && host.length > d.length - 1));
}

const realFetch = globalThis.fetch;
globalThis.__still = {
  sdkVersion: "1.0.0",
  settings: {},
  crypto: { sha256: () => "", base64Encode: (s) => s, base64Decode: (s) => s },
  storage: { get: () => null, set: () => true, remove: () => {} },
  fetch: async (url, opts = {}) => {
    let current = String(url);
    for (let hop = 0; hop <= 5; hop++) {
      const host = new URL(current).hostname;
      if (!domainAllowed(host)) {
        const e = new Error("PermissionViolation: domain not declared: " + host);
        e.code = "PermissionViolation";
        throw e;
      }
      const r = await realFetch(current, {
        method: opts.method || "GET",
        headers: opts.headers || {},
        body: opts.body || undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(opts.timeoutMs || 10000)
      });
      if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
        current = new URL(r.headers.get("location"), current).href;
        continue;
      }
      const body = await r.text();
      return {
        ok: r.ok, status: r.status, url: r.url || current,
        headers: { get: (n) => r.headers.get(n), raw: () => Object.fromEntries(r.headers) },
        text: async () => body,
        json: async () => JSON.parse(body)
      };
    }
    throw new Error("too many redirects");
  }
};

const provider = (await import(join(root, "providers", which + ".js"))).default;
const report = { provider: which, title, ok: false, stages: {} };
try {
  await provider.initialize({ sdkVersion: "1.0.0", extensionId, extensionVersion: "1.0.0", settings: {} });
  const found = await provider.searchAnime(title);
  report.stages.search = { count: found.length, first: found[0] || null };
  const meta = {
    anilist_id: anilistIdRaw ? Number(anilistIdRaw) : null,
    title, title_hints: [], season: 1, format: "TV", release_year: null
  };
  const resolved = await provider.resolveAnime(meta);
  report.stages.resolve = resolved;
  if (!resolved) { console.log(JSON.stringify(report, null, 2)); console.error("BLOCKED: resolveAnime returned null"); process.exit(10); }
  const episodes = await provider.getEpisodes(resolved);
  const epNum = epRaw ? Number(epRaw) : 1;
  const episode = episodes.find((e) => e.number === epNum) || null;
  report.stages.episodes = { count: episodes.length, target: episode };
  if (!episode) { console.log(JSON.stringify(report, null, 2)); console.error("BLOCKED: episode " + epNum + " not listed"); process.exit(10); }
  const audio = audioRaw || "sub";
  const streams = await provider.getStreams(episode, { audio: audio === "dub" ? "Dub" : "Sub" });
  report.stages.streams = streams.map((s) => ({
    url: s.url, transport: s.transport, audio: s.audio,
    server_name: s.server_name, quality: s.quality,
    headers: s.headers.map((h) => h.name), subtitles: s.subtitles.length
  }));
  report.ok = streams.length > 0 && streams.every((s) => ["hls", "dash", "mp4"].includes(s.transport));
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 10);
} catch (e) {
  report.error = String(e && e.stack || e);
  console.log(JSON.stringify(report, null, 2));
  process.exit(10);
}
