#!/usr/bin/env node
// Validates repository index + every provider script against the rules
// enforced by STILL's Rust manifest/security layer (schema_version 1,
// sdk 1.0.0, unique ids, semver, relative entry points, sha256) plus the
// JS module contract. Mirrors: Native-Anime-Android (agy/extension-system)
// native/src/extensions/{manifest,security,types}.rs
// Usage: node scripts/validate.mjs [--live-index]   (CI runs the default)
import { readFileSync, existsSync, mkdtempSync, writeFileSync, cpSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import { REPO, SHIPPED, HELD } from "./extensions.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
const fail = (m) => failures.push(m);
const ok = (m) => console.log("  ok:", m);

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const METHOD_FOR_CAP = {
  search: "searchAnime", resolve_anime: "resolveAnime", episodes: "getEpisodes",
  streams: "getStreams", servers: "getServers", subtitles: "getSubtitles",
  refresh_stream: "refreshStream", settings: "getSettings"
};
const FORBIDDEN = [
  /\beval\s*\(/, /\bFunction\s*\(/, /\brequire\s*\(/, /\bprocess\./,
  /\b__host\b/, /\blocalStorage\b/, /\bdocument\./, /\bwindow\./
];

function semverOk(v) {
  return typeof v === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v.trim());
}
function entryOk(p) {
  return typeof p === "string" && p.length > 0 && p.length <= 200 &&
    !p.includes("\\") && !p.startsWith("/") && !p.split("/").includes("..") &&
    /\.(js|mjs)$/i.test(p);
}
function domainOk(d) {
  if (typeof d !== "string" || !d || d === "*") return false;
  const host = d.startsWith("*.") ? d.slice(2) : d;
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(host);
}

async function loadProvider(entryPoint) {
  // Fresh import per provider in a child process would be cleaner; in-process
  // ESM cache is keyed by URL+query so each file loads exactly once here.
  const url = pathToFileURL(join(root, entryPoint)).href + "?validate=" + Date.now();
  const mod = await import(url);
  return mod.default;
}

async function main() {
  console.log("== manifest definitions ==");
  const seen = new Set();
  for (const ext of SHIPPED) {
    if (ext.schema_version !== 1) fail(`${ext.id}: schema_version must be 1`);
    if (!ID_RE.test(ext.id)) fail(`${ext.id}: invalid extension id`);
    if (seen.has(ext.id)) fail(`${ext.id}: duplicate id`);
    seen.add(ext.id);
    if (!ext.name || !ext.name.trim()) fail(`${ext.id}: empty name`);
    if (!semverOk(ext.version)) fail(`${ext.id}: version not semver (${ext.version})`);
    if (ext.sdk_version !== "1.0.0") fail(`${ext.id}: sdk_version must be 1.0.0 (got ${ext.sdk_version})`);
    if (!entryOk(ext.entry_point)) fail(`${ext.id}: unsafe entry_point ${ext.entry_point}`);
    const domains = ext.network_permissions && ext.network_permissions.domains;
    if (!Array.isArray(domains) || !domains.length) fail(`${ext.id}: network_permissions.domains empty`);
    else for (const d of domains) if (!domainOk(d)) fail(`${ext.id}: bad domain pattern '${d}'`);
    if (ext.network_permissions && ext.network_permissions.allow_http_loopback_for_tests !== false)
      fail(`${ext.id}: allow_http_loopback_for_tests must be false in production`);
  }
  if (failures.length === 0) ok(`${SHIPPED.length} shipped definitions sane`);
  else SHIPPED.forEach((e) => { if (!failures.some((f) => f.startsWith(e.id))) ok(e.id); });

  console.log("== index.json ==");
  const indexPath = join(root, "index.json");
  if (!existsSync(indexPath)) {
    fail("index.json missing — run: node scripts/generate-index.mjs");
  } else {
    const index = JSON.parse(readFileSync(indexPath, "utf8"));
    if (index.schema_version !== 1) fail("index: schema_version must be 1");
    if (!ID_RE.test(index.id || "")) fail(`index: bad repo id '${index.id}'`);
    if ((index.id || "") !== REPO.id) fail(`index: id ${index.id} != extensions.mjs ${REPO.id}`);
    const idxSeen = new Set();
    for (const ext of index.extensions || []) {
      if (idxSeen.has(ext.id)) fail(`index: duplicate extension id ${ext.id}`);
      idxSeen.add(ext.id);
      if (!/^[0-9a-f]{64}$/i.test(ext.sha256 || "")) fail(`index: ${ext.id} sha256 not 64-hex`);
      if (!entryOk(ext.entry_point)) fail(`index: ${ext.id} bad entry_point`);
      const file = join(root, ext.entry_point);
      if (!existsSync(file)) { fail(`index: ${ext.id} entry file missing`); continue; }
      const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
      if (actual !== String(ext.sha256).toLowerCase())
        fail(`index: ${ext.id} sha256 mismatch (regenerate index)`);
    }
    for (const def of SHIPPED)
      if (!idxSeen.has(def.id)) fail(`index: shipped extension ${def.id} not published in index.json`);
    for (const held of HELD)
      if (idxSeen.has(held.id)) fail(`index: held extension ${held.id} must not be in index.json`);
    if (failures.length === 0) ok("index.json consistent with definitions and files");
  }

  console.log("== provider scripts ==");
  // node --check needs .mjs for ESM syntax in a .js file.
  const tmp = mkdtempSync(join(root, ".validate-tmp-"));
  try {
    for (const ext of [...SHIPPED, ...HELD.map((h) => ({ id: h.id, entry_point: h.entry_point, capabilities: {} }))]) {
      const file = join(root, ext.entry_point);
      if (!existsSync(file)) { fail(`${ext.id}: file missing`); continue; }
      const src = readFileSync(file, "utf8");
      const asMjs = join(tmp, ext.id.replace(/[^a-z0-9]/g, "_") + ".mjs");
      writeFileSync(asMjs, src);
      try {
        execFileSync(process.execPath, ["--check", asMjs], { stdio: "pipe" });
      } catch (e) {
        fail(`${ext.id}: JS syntax error: ${String(e.stderr || e.message).slice(0, 300)}`);
        continue;
      }
      for (const re of FORBIDDEN)
        if (re.test(src)) fail(`${ext.id}: forbidden pattern ${re} (sandbox escape surface)`);
      // Module contract: load with a minimal __still stub.
      globalThis.__still = {
        sdkVersion: "1.0.0",
        fetch: async () => ({ ok: true, status: 200, url: "", headers: { get: () => null }, text: async () => "{}", json: async () => ({}) }),
        crypto: { sha256: () => "0".repeat(64), base64Encode: (s) => s, base64Decode: (s) => s },
        storage: { get: () => null, set: () => true, remove: () => {} },
        settings: {}
      };
      let provider;
      try { provider = await loadProvider(ext.entry_point); }
      catch (e) { fail(`${ext.id}: import failed: ${e && e.message}`); continue; }
      if (!provider || typeof provider !== "object") { fail(`${ext.id}: no default export object`); continue; }
      for (const m of ["initialize", "searchAnime", "resolveAnime", "getEpisodes", "getStreams"])
        if (typeof provider[m] !== "function") fail(`${ext.id}: missing required method ${m}()`);
      for (const [cap, method] of Object.entries(METHOD_FOR_CAP)) {
        if (ext.capabilities && ext.capabilities[cap] === true && typeof provider[method] !== "function")
          fail(`${ext.id}: capability ${cap}=true but ${method}() missing`);
        if (ext.capabilities && ext.capabilities[cap] !== true && typeof provider[method] === "function" &&
            method === "refreshStream")
          fail(`${ext.id}: refreshStream() implemented but capability refresh_stream != true`);
      }
      try { await provider.initialize({ sdkVersion: "1.0.0", extensionId: ext.id, extensionVersion: "0.0.0", settings: {} }); }
      catch (e) { fail(`${ext.id}: initialize() threw: ${e && e.message}`); }
      if (typeof provider.dispose === "function") { try { provider.dispose(); } catch {} }
      ok(`${ext.id}: syntax + contract`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  console.log("== fetch domain coverage (static scan) ==");
  // Every https base a shipped provider fetches must be declared. Scan for
  // URL literals on the known base constants + literal https:// hosts used
  // in fetch-adjacent code; declared wildcards cover embed subdomains.
  for (const ext of SHIPPED) {
    const src = readFileSync(join(root, ext.entry_point), "utf8");
    const hosts = new Set([...src.matchAll(/https:\/\/([a-z0-9.-]+)/gi)].map((m) => m[1].toLowerCase()));
    const declared = ext.network_permissions.domains.map((d) => d.toLowerCase());
    for (const h of hosts) {
      const covered = declared.some((d) =>
        d === h || (d.startsWith("*.") && h.length > d.length - 1 && h.endsWith(d.slice(1)) && h !== d.slice(2)));
      if (!covered) console.log(`  note: ${ext.id} mentions https://${h} not in network_permissions (ok only if never fetched, e.g. returned playback URL)`);
    }
  }

  if (failures.length) {
    console.error(`\nVALIDATION FAILED (${failures.length}):`);
    for (const f of failures) console.error("  -", f);
    process.exit(1);
  }
  console.log("\nVALIDATION PASSED");
}

await main();
