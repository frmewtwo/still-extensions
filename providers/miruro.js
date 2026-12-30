/**
 * Miruro for STILL (SDK v1.0.0) — anime-only provider.
 *
 * Adapted from mewtwo-repo providers/miruro.js (MIT, see NOTICE.md).
 * Uses Miruro's JSON API mirrors. Catalogue ids in this API are real
 * AniList ids, so resolveAnime can verify identity exactly by id and
 * never has to guess a season from a title.
 *
 * Host contract (docs/EXTENSION_SDK.md):
 *  - __still.fetch(url, {method, headers, body, timeoutMs})
 *      -> Promise<{ok,status,url,headers:{get(name)},text(),json()}>
 *  - Streams returned must be native only (hls/dash/mp4). Embed-typed
 *    entries the API mixes in are dropped here, never returned.
 *
 * QuickJS/runtime constraints this file is written against:
 *  - The host executes one extension call at a time on a warm, single-threaded
 *    context (evicted after idle, or when version/settings change). Promise.all
 *    works for independent fetches, but there is no per-request abort API.
 *  - __still.fetch binds timeoutMs on the host side (500..12000 ms). We bound
 *    every request by the remaining operation-wide budget as well.
 *  - __still.storage survives context recreation in the current host process
 *    (not app restarts); mirror health is persisted there, bounded to the
 *    three declared API hosts.
 */
"use strict";

var PROVIDER_ID = "still.miruro";
var PROVIDER_NAME = "Miruro";
var API_HOSTS = [
  "https://api.hiyori.tv",
  "https://miruro.zenos.my.id",
  "https://www.neoanime.tv"
];
var DEFAULT_PROVIDER_ORDER = [
  "bee", "bonk", "hop", "kiwi", "pewe", "ally", "nun", "bun", "twin",
  "cog", "moo", "sun", "knob", "telli"
];
var API_HEADERS = {
  Accept: "application/json",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
};
// Header names STILL's playback sanitizer forbids; dropped silently.
var FORBIDDEN_HEADERS = {
  host: 1, connection: 1, "content-length": 1, "transfer-encoding": 1,
  "proxy-authorization": 1, range: 1, cookie: 1, upgrade: 1,
  "keep-alive": 1, te: 1, trailer: 1
};

// ---- bounded operation / cache policy --------------------------------------
var REQUEST_TIMEOUT_CAP_MS = 8000; // preserve the existing per-request ceiling
var MIN_REQUEST_MS = 500;          // host clamps fetch timeoutMs to >= 500
var LOOKUP_BUDGET_MS = 9000;       // leaves headroom under the 15s host deadline
var RESOLVE_BUDGET_MS = 9000;
var EPISODES_BUDGET_MS = 9000;
var STREAM_BUDGET_MS = 12000;      // 15s host deadline minus serialization/settle
var MAX_LOOKUP_HTTP = 9;           // at most 3 paths * 3 mirrors
var MAX_STREAM_HTTP = 18;          // bounded degraded-path amplification (was 45)
var MIRROR_RESERVE_MS = 700;       // keep a slice for the next eligible mirror
var CACHE_MAX_ENTRIES = 64;
var DIAGNOSTICS_MAX = 8;
// Metadata/search/episodes are safe to reuse briefly in this warm context.
// Stream route payloads are NEVER stored: signed/expiring URLs must not be
// replayed by this layer, and explicit re-resolution must reach the network.
var CACHE_TTL_MS = {
  search: 60000,
  info: 300000,
  episodes: 300000
};

// ---- bounded, health-aware mirror state ------------------------------------
var EWMA_ALPHA = 0.3;
var DEFAULT_EWMA_MS = 2500;
var MIRROR_FAILURE_COOLDOWN_BASE_MS = 5000;
var MIRROR_FAILURE_COOLDOWN_MAX_MS = 60000;
var MIRROR_ACCESS_COOLDOWN_MS = 600000;
var MIRROR_HEALTH_MAX_AGE_MS = 30 * 60 * 1000;
var HEALTH_STORAGE_KEY = "miruro.mirrorHealth.v1";

var QUALITY_RE = /(\d{3,4})\s*p/i;
var SUBTITLE_KIND_ALLOWED = {
  "": 1, captions: 1, caption: 1, subtitles: 1, subtitle: 1,
  forced: 1, signs: 1, songs: 1
};

var state = null;

function newState(settingsObject) {
  return {
    settings: settingsObject || {},
    providerOrderList: [],
    providerRankMap: {},
    quality: "auto",
    qualityHeight: 0,
    cacheScope: "",
    cache: new Map(),
    inflight: new Map(),
    mirrorHealth: {},
    diagnostics: [],
    lastDiagnostics: null
  };
}
function ensureState() {
  if (!state) {
    state = newState({});
    refreshSettingsState();
  }
  return state;
}

function cfg(key, fallback) {
  var s = ensureState().settings;
  var v = s ? s[key] : null;
  return v == null || v === "" ? fallback : v;
}
function maxAttempts() {
  var n = parseInt(cfg("maxServers", "5"), 10);
  if (!isFinite(n)) n = 5;
  return Math.max(1, Math.min(8, n));
}
function qualityHeightOf(pref) {
  var m = String(pref || "").match(QUALITY_RE);
  return m ? Number(m[1]) : 0;
}
function qualityPreference() {
  return ensureState().quality;
}
function parseProviderOrder() {
  var list = String(cfg("providerOrder", "") || "")
    .split(/[,\n;]+/).map(function (x) { return x.trim().toLowerCase(); })
    .filter(Boolean);
  if (!list.length) list = DEFAULT_PROVIDER_ORDER.slice();
  var rank = {};
  for (var i = 0; i < list.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(rank, list[i])) rank[list[i]] = i;
  }
  return { order: list, rank: rank };
}
function refreshSettingsState() {
  var st = ensureState();
  var parsed = parseProviderOrder();
  st.providerOrderList = parsed.order;
  st.providerRankMap = parsed.rank;
  st.quality = String(cfg("qualityPreference", "auto") || "auto").toLowerCase();
  st.qualityHeight = qualityHeightOf(st.quality);
  st.cacheScope = "po=" + parsed.order.join(",") + "|q=" + st.quality +
    "|ms=" + String(cfg("maxServers", "5"));
}
function providerOrder() {
  return ensureState().providerOrderList;
}
function rankProvider(name) {
  var key = String(name || "").toLowerCase();
  var rank = ensureState().providerRankMap;
  return Object.prototype.hasOwnProperty.call(rank, key) ? rank[key] : 999;
}

// ---- diagnostics -----------------------------------------------------------
function createOp(operation, budgetMs, maxHttp) {
  var now = Date.now();
  return {
    operation: operation,
    startedAt: now,
    deadline: now + budgetMs,
    maxHttp: maxHttp,
    http: 0,
    mirrorAttempts: 0,
    routeAttempts: 0,
    serverAttempts: 0,
    cacheHits: 0,
    cacheMisses: 0,
    coalesced: 0,
    hostCacheHits: 0,
    timeout: null,
    outcome: "pending",
    attemptedRoutes: {}
  };
}
function remainingMs(op) {
  return op.deadline - Date.now();
}
function noteTimeout(op, category) {
  if (!op.timeout) op.timeout = category;
}
function finishOp(op, outcome) {
  op.outcome = outcome;
  var diag = {
    operation: op.operation,
    duration_ms: Math.max(0, Date.now() - op.startedAt),
    http_requests: op.http,
    mirror_attempts: op.mirrorAttempts,
    route_attempts: op.routeAttempts,
    server_attempts: op.serverAttempts,
    cache_hits: op.cacheHits,
    cache_misses: op.cacheMisses,
    coalesced_requests: op.coalesced,
    host_cache_hits: op.hostCacheHits,
    timeout: op.timeout,
    outcome: op.outcome
  };
  // If dispose() ran while this operation was in flight, do not recreate
  // state just to record a stale diagnostic.
  if (state) {
    state.lastDiagnostics = diag;
    state.diagnostics.push(diag);
    if (state.diagnostics.length > DIAGNOSTICS_MAX) state.diagnostics.shift();
  }
  // One compact summary only when something non-trivial happened; normal
  // single-request playback stays quiet. No URLs, query strings or headers.
  if (diag.outcome !== "ok" || diag.http_requests > 1 || diag.timeout ||
      diag.coalesced_requests > 0 || (diag.cache_misses > 0 && diag.http_requests === 0)) {
    try { console.warn("Miruro diag " + JSON.stringify(diag)); } catch (e) {}
  }
  return diag;
}

// ---- HTTP via STILL native bridge -----------------------------------------
function makeError(kind, message, props) {
  var e = new Error(message);
  e.kind = kind;
  if (props) {
    for (var k in props) {
      if (Object.prototype.hasOwnProperty.call(props, k)) e[k] = props[k];
    }
  }
  return e;
}
function responseHeader(r, name) {
  try {
    if (r && r.headers && typeof r.headers.get === "function") return r.headers.get(name);
  } catch (e) {}
  return null;
}
function parseRetryAfterMs(value) {
  if (value == null || value === "") return 0;
  var s = String(value).trim();
  if (/^\d+$/.test(s)) {
    var secs = Number(s);
    if (!isFinite(secs)) return 0;
    return Math.max(1000, Math.min(600000, secs * 1000));
  }
  var when = Date.parse(s);
  if (isFinite(when)) {
    var delta = when - Date.now();
    return Math.max(1000, Math.min(600000, delta));
  }
  return 0;
}
function classifyTransportError(e) {
  if (e && e.kind) return e;
  var code = e && e.code ? String(e.code) : "";
  if (code === "RateLimited" || Number(e && e.status) === 429) {
    var msg = String(e && e.message || "");
    var m = msg.match(/(?:retry\s+after|cooling\s+down\s*\()\s*(\d+)\s*s/i);
    var ra = m ? Math.max(1000, Math.min(600000, Number(m[1]) * 1000))
      : (Number(e && e.retryAfterMs) > 0 ? Math.min(600000, Number(e.retryAfterMs)) : 60000);
    return makeError("host_rate_limit", "Rate limited by host", {
      retryAfterMs: ra, retryable: false, stopOperation: true
    });
  }
  if (code === "PermissionViolation") {
    return makeError("permission", "Permission denied by host", {
      retryable: false, stopOperation: true
    });
  }
  if (code === "NetworkTimeout") return makeError("timeout", "Network timeout", { retryable: true });
  if (code === "ProviderUnavailable") return makeError("network", "Network unavailable", { retryable: true });
  var raw = String(e && e.message || e || "");
  if (/timeout|timed out/i.test(raw)) return makeError("timeout", "Network timeout", { retryable: true });
  return makeError("network", "Network error", { retryable: true });
}
function fetchText(url, timeoutMs, op) {
  var doFetch = (typeof __still !== "undefined" && __still && typeof __still.fetch === "function" && __still.fetch) ||
    (typeof globalThis !== "undefined" && globalThis.fetch ? globalThis.fetch : null);
  if (!doFetch) return Promise.reject(makeError("network", "No HTTP bridge", { retryable: true }));
  return Promise.resolve().then(function () {
    return doFetch(url, { headers: API_HEADERS, timeoutMs: timeoutMs });
  }).then(function (r) {
    if (r && r.fromCache) op.hostCacheHits++;
    var status = Number(r && r.status || 0);
    if (status >= 400) {
      if (status === 429) {
        var retryAfter = parseRetryAfterMs(responseHeader(r, "retry-after"));
        throw makeError("rate_limit", "HTTP 429", {
          status: 429, retryAfterMs: retryAfter || 60000, retryable: true
        });
      }
      if (status === 404) throw makeError("not_found", "HTTP 404", { status: 404, retryable: true });
      if (status === 408) throw makeError("timeout", "HTTP 408", { status: 408, retryable: true });
      if (status === 401 || status === 403) {
        // Explicit access denial: never bypass it by rotating mirrors.
        throw makeError("access_denied", "HTTP " + status, {
          status: status, retryable: false, stopOperation: true
        });
      }
      if (status >= 500) throw makeError("http_5xx", "HTTP " + status, { status: status, retryable: true });
      throw makeError("http_4xx", "HTTP " + status, { status: status, retryable: false });
    }
    if (status && status < 200) {
      throw makeError("http_4xx", "HTTP " + status, { status: status, retryable: false });
    }
    if (typeof r.text === "function") return r.text();
    if (r && typeof r.body === "string") return r.body;
    if (r && typeof r.json === "function") {
      return r.json().then(function (v) { return JSON.stringify(v); });
    }
    return "";
  }).catch(function (e) {
    var err = classifyTransportError(e);
    if (err.kind === "timeout") noteTimeout(op, "request_timeout");
    throw err;
  });
}

// ---- mirror health ---------------------------------------------------------
function storageGetSafe(key) {
  try {
    var st = typeof __still !== "undefined" && __still && __still.storage;
    if (st && typeof st.get === "function") return st.get(key);
  } catch (e) {}
  return null;
}
function storageSetSafe(key, value) {
  try {
    var st = typeof __still !== "undefined" && __still && __still.storage;
    if (st && typeof st.set === "function") return st.set(key, value);
  } catch (e) {}
  return false;
}
function blankMirrorRecord() {
  return {
    ewmaMs: null,
    failures: 0,
    cooldownUntil: 0,
    recovering: false,
    lastSuccessAt: 0,
    lastFailureAt: 0,
    lastKind: ""
  };
}
function mirrorRec(host) {
  var map = ensureState().mirrorHealth;
  if (!map[host]) map[host] = blankMirrorRecord();
  return map[host];
}
function finitePositive(v) {
  var n = Number(v);
  return isFinite(n) && n > 0 ? n : 0;
}
function loadMirrorHealth() {
  var st = ensureState();
  var raw = storageGetSafe(HEALTH_STORAGE_KEY);
  if (!raw) return;
  var parsed;
  try { parsed = JSON.parse(raw); } catch (e) { return; }
  if (!parsed || typeof parsed !== "object") return;
  var updatedAt = finitePositive(parsed.updatedAt);
  var now = Date.now();
  if (!updatedAt || updatedAt > now + 300000 || now - updatedAt > MIRROR_HEALTH_MAX_AGE_MS) return;
  var hosts = parsed.hosts;
  if (!hosts || typeof hosts !== "object") return;
  for (var i = 0; i < API_HOSTS.length; i++) {
    var host = API_HOSTS[i];
    var saved = hosts[host];
    if (!saved || typeof saved !== "object") continue;
    var rec = blankMirrorRecord();
    var ewma = finitePositive(saved.ewmaMs);
    rec.ewmaMs = ewma ? Math.min(ewma, 600000) : null;
    rec.failures = Math.max(0, Math.min(20, parseInt(saved.failures, 10) || 0));
    // Even tampered storage cannot pin a mirror in cooldown beyond the
    // provider's own maximum, or push timestamps into the future.
    rec.cooldownUntil = Math.min(finitePositive(saved.cooldownUntil), now + MIRROR_ACCESS_COOLDOWN_MS);
    rec.lastSuccessAt = Math.min(finitePositive(saved.lastSuccessAt), now);
    rec.lastFailureAt = Math.min(finitePositive(saved.lastFailureAt), now);
    rec.lastKind = String(saved.lastKind || "").slice(0, 24);
    if (rec.cooldownUntil > now) {
      rec.recovering = false;
    } else if (rec.cooldownUntil > 0) {
      // Cooldown elapsed while no runtime was alive: this is a recovery probe
      // on the next real operation, not an extra health-check request.
      rec.cooldownUntil = 0;
      rec.recovering = true;
    }
    st.mirrorHealth[host] = rec;
  }
}
function saveMirrorHealth() {
  var st = ensureState();
  var hosts = {};
  for (var i = 0; i < API_HOSTS.length; i++) {
    var host = API_HOSTS[i];
    var rec = st.mirrorHealth[host];
    if (!rec) continue;
    hosts[host] = {
      ewmaMs: rec.ewmaMs == null ? null : Math.round(rec.ewmaMs),
      failures: rec.failures,
      cooldownUntil: rec.cooldownUntil,
      lastSuccessAt: rec.lastSuccessAt,
      lastFailureAt: rec.lastFailureAt,
      lastKind: rec.lastKind
    };
  }
  try {
    storageSetSafe(HEALTH_STORAGE_KEY, JSON.stringify({ updatedAt: Date.now(), hosts: hosts }));
  } catch (e) {}
}
function mirrorCandidates(now) {
  var out = [];
  for (var i = 0; i < API_HOSTS.length; i++) {
    var host = API_HOSTS[i];
    var rec = mirrorRec(host);
    if (rec.cooldownUntil > now) continue;
    if (rec.cooldownUntil > 0) {
      rec.cooldownUntil = 0;
      rec.recovering = true;
    }
    var ewma = rec.ewmaMs != null ? rec.ewmaMs : DEFAULT_EWMA_MS;
    var score = i * 20 + ewma + Math.min(5, rec.failures) * 1200 + 100;
    if (rec.ewmaMs == null) score += 100;
    if (!rec.lastSuccessAt) score += 100;
    else if (now - rec.lastSuccessAt > 5 * 60 * 1000) score += 200;
    if (rec.recovering) score -= 5000;
    out.push({ host: host, idx: i, score: score });
  }
  out.sort(function (a, b) { return a.score - b.score || a.idx - b.idx; });
  var hosts = [];
  for (var j = 0; j < out.length; j++) hosts.push(out[j].host);
  return hosts;
}
function recordMirrorSuccess(host, latencyMs, now) {
  if (!state) return;
  var rec = mirrorRec(host);
  var l = Math.max(1, Math.min(600000, Number(latencyMs) || 1));
  rec.ewmaMs = rec.ewmaMs == null ? l : Math.round(rec.ewmaMs * (1 - EWMA_ALPHA) + l * EWMA_ALPHA);
  rec.failures = 0;
  rec.cooldownUntil = 0;
  rec.recovering = false;
  rec.lastSuccessAt = now;
  rec.lastKind = "ok";
  saveMirrorHealth();
}
function recordMirrorFailure(host, err, now) {
  if (!state) return;
  var rec = mirrorRec(host);
  rec.lastFailureAt = now;
  rec.lastKind = String(err && err.kind || "error");
  var kind = rec.lastKind;
  if (kind === "rate_limit" || kind === "host_rate_limit") {
    var wait = err && err.retryAfterMs ? err.retryAfterMs : 60000;
    wait = Math.max(1000, Math.min(600000, wait));
    rec.failures = Math.min(20, rec.failures + 1);
    rec.cooldownUntil = Math.max(rec.cooldownUntil || 0, now + wait);
    rec.recovering = false;
  } else if (kind === "not_found") {
    // Genuine route absence, not evidence that the mirror itself is down.
  } else if (kind === "malformed" || kind === "api_error") {
    // Bad payloads count against mirror health (ranking penalty) but do not
    // hard-cooldown the mirror, so another route/server can still fall back
    // within the same operation.
    rec.failures = Math.min(20, rec.failures + 1);
    rec.recovering = false;
  } else if (kind === "access_denied" || kind === "permission") {
    rec.failures = Math.min(20, rec.failures + 1);
    rec.cooldownUntil = Math.max(rec.cooldownUntil || 0, now + MIRROR_ACCESS_COOLDOWN_MS);
    rec.recovering = false;
  } else {
    rec.failures = Math.min(20, rec.failures + 1);
    rec.recovering = false;
    // Back off after any observed health failure (5s, 10s, 20s, 40s, 60s cap).
    // Once the cooldown elapses, the next REAL operation probes this mirror
    // first; no standalone health-check request is ever issued.
    var exp = Math.min(4, rec.failures - 1);
    var cooldown = Math.min(MIRROR_FAILURE_COOLDOWN_MAX_MS,
      MIRROR_FAILURE_COOLDOWN_BASE_MS * Math.pow(2, exp));
    rec.cooldownUntil = Math.max(rec.cooldownUntil || 0, now + cooldown);
  }
  saveMirrorHealth();
}

// ---- bounded parsed-response cache + in-flight dedupe ----------------------
function cacheTtlFor(kind) {
  return CACHE_TTL_MS[kind] || 0;
}
function pruneExpiredCache(now) {
  var cache = ensureState().cache;
  cache.forEach(function (entry, key) {
    if (!entry || entry.expiresAt <= now) cache.delete(key);
  });
}
function cacheGet(op, key) {
  var cache = ensureState().cache;
  var entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  // LRU touch.
  cache.delete(key);
  cache.set(key, entry);
  op.cacheHits++;
  return entry.value;
}
function cacheSet(key, value, ttlMs, now) {
  var cache = ensureState().cache;
  pruneExpiredCache(now);
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { value: value, expiresAt: now + ttlMs });
  while (cache.size > CACHE_MAX_ENTRIES) {
    var oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}
function validateApiPayload(json, kind) {
  if (!json || typeof json !== "object") {
    throw makeError("malformed", "Empty Miruro API response", { retryable: true });
  }
  if (json.success === false) {
    var message = String(json.message || json.error || "");
    if (/not\s*found|no\s+results|unavailable|not\s+available/i.test(message)) {
      throw makeError("not_found", "API reported not found", { retryable: true });
    }
    throw makeError("api_error", "API failure", { retryable: true });
  }
  var value = json.results && typeof json.results === "object" && !Array.isArray(json.results)
    ? json.results : json;
  if (kind === "episodes") {
    if (value && value.results && value.results.providers) value = value.results;
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        !value.providers || typeof value.providers !== "object" || Array.isArray(value.providers)) {
      throw makeError("malformed", "Malformed episodes response", { retryable: true });
    }
  } else if (kind === "search") {
    var looksLikeList = Array.isArray(value) || (value && (
      Array.isArray(value.results) || Array.isArray(value.suggestions) ||
      Array.isArray(value.items) || Array.isArray(value.anime) ||
      (value.results && typeof value.results === "object")
    ));
    if (!looksLikeList) throw makeError("malformed", "Malformed search response", { retryable: true });
  } else if (kind === "info") {
    var meta = value && value.data ? value.data : value;
    if (meta && meta.results && typeof meta.results === "object") meta = meta.results;
    if (!meta || typeof meta !== "object" || Array.isArray(meta) ||
        (meta.id == null && !meta.title)) {
      throw makeError("malformed", "Malformed info response", { retryable: true });
    }
  }
  return value;
}
async function fetchFromMirrors(path, op, kind, options) {
  var candidates = mirrorCandidates(Date.now());
  if (!candidates.length) {
    throw makeError("cooldown", "All Miruro API mirrors are cooling down", { retryable: false });
  }
  var lastError = null;
  var reach = op.deadline;
  if (options && options.attemptDeadline && options.attemptDeadline < reach) reach = options.attemptDeadline;
  for (var i = 0; i < candidates.length; i++) {
    if (lastError && lastError.stopOperation) break;
    if (op.http >= op.maxHttp) {
      noteTimeout(op, "request_budget");
      break;
    }
    var host = candidates[i];
    var routeKey = host + "\n" + path;
    // Never repeat the exact same mirror+route pair inside one operation,
    // even if fallback logic arrives at it twice.
    if (op.attemptedRoutes[routeKey]) continue;
    var now = Date.now();
    var remaining = reach - now;
    if (remaining < MIN_REQUEST_MS) {
      noteTimeout(op, "operation_deadline");
      break;
    }
    var remainingMirrors = candidates.length - i - 1;
    var timeoutMs = Math.min(REQUEST_TIMEOUT_CAP_MS, remaining - remainingMirrors * MIRROR_RESERVE_MS);
    if (timeoutMs < MIN_REQUEST_MS) {
      var share = Math.floor(remaining / (remainingMirrors + 1));
      timeoutMs = Math.min(REQUEST_TIMEOUT_CAP_MS, Math.max(MIN_REQUEST_MS, share));
    }
    if (timeoutMs > remaining) timeoutMs = remaining;
    if (timeoutMs < MIN_REQUEST_MS) {
      noteTimeout(op, "operation_deadline");
      break;
    }
    op.http++;
    op.mirrorAttempts++;
    op.attemptedRoutes[routeKey] = 1;
    var started = Date.now();
    try {
      var body = await fetchText(host + "/" + path, timeoutMs, op);
      var parsed;
      try { parsed = JSON.parse(body || "null"); }
      catch (parseError) {
        throw makeError("malformed", "Invalid JSON from Miruro API", { retryable: true });
      }
      var value = validateApiPayload(parsed, kind);
      var ended = Date.now();
      recordMirrorSuccess(host, ended - started, ended);
      return value;
    } catch (e) {
      var err = classifyTransportError(e);
      var failedAt = Date.now();
      recordMirrorFailure(host, err, failedAt);
      lastError = err;
      if (err.stopOperation || !err.retryable) break;
    }
  }
  if (lastError) throw lastError;
  throw makeError("cooldown", "No Miruro API mirror was eligible", { retryable: false });
}

// `options`: { kind, forceRefresh, noRead, noStore, ttlMs, attemptDeadline }
function apiGet(path, op, options) {
  options = options || {};
  var kind = options.kind || "generic";
  var ttl = options.noStore ? 0 : (options.ttlMs != null ? options.ttlMs : cacheTtlFor(kind));
  var read = ttl > 0 && !options.forceRefresh && !options.noRead;
  var write = ttl > 0 && !options.noStore;
  var key = kind + "\n" + ensureState().cacheScope + "\n" + path;
  if (read) {
    var hit = cacheGet(op, key);
    if (hit) return Promise.resolve(hit);
    op.cacheMisses++;
  }
  var st = ensureState();
  var inFlight = st.inflight;
  var existing = inFlight.get(key);
  if (existing) {
    op.coalesced++;
    return existing;
  }
  var request = fetchFromMirrors(path, op, kind, options);
  var shared = request.then(function (value) {
    if (state === st) {
      if (write) cacheSet(key, value, ttl, Date.now());
      if (inFlight.get(key) === shared) inFlight.delete(key);
    }
    return value;
  }, function (err) {
    if (state === st && inFlight.get(key) === shared) inFlight.delete(key);
    throw err;
  });
  inFlight.set(key, shared);
  return shared;
}

// ---- small helpers ---------------------------------------------------------
function normTitle(s) {
  return String(s || "").toLowerCase().replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}
function titleOf(item) {
  var t = item && item.title;
  if (typeof t === "string") return t;
  if (t && typeof t === "object") return t.english || t.romaji || t.native || "";
  return "";
}
function toMatch(item) {
  if (!item || item.id == null) return null;
  var id = Number(item.id);
  if (!isFinite(id) || id < 1) return null;
  var title = titleOf(item);
  if (!title) return null;
  var year = Number(item.seasonYear || item.year) || null;
  return {
    provider_id: PROVIDER_ID,
    provider_anime_id: String(id),
    anilist_id: id, // this API's catalogue ids ARE AniList ids
    title: title,
    season: null, // API exposes no season NUMBER; only set when id-verified
    format: item.format ? String(item.format) : null,
    release_year: year && year > 0 ? year : null
  };
}
function itemsFrom(payload) {
  var rows = Array.isArray(payload) ? payload :
    (payload && (payload.results || payload.suggestions || payload.items || payload.anime)) || [];
  if (!Array.isArray(rows)) return [];
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var m = toMatch(rows[i]);
    if (m) out.push(m);
  }
  return out;
}

// ---- SDK contract ----------------------------------------------------------
async function initialize(context) {
  if (context && context.sdkVersion && String(context.sdkVersion).split(".")[0] !== "1") {
    throw new Error("Miruro requires STILL SDK 1.x, got " + context.sdkVersion);
  }
  state = newState((context && context.settings) || {});
  refreshSettingsState();
  loadMirrorHealth();
  return { ok: true };
}

async function searchAnime(query) {
  var op = createOp("searchAnime", LOOKUP_BUDGET_MS, MAX_LOOKUP_HTTP);
  var q = typeof query === "string" ? query : String((query && query.title) || "");
  q = q.trim();
  if (!q) {
    finishOp(op, "empty_query");
    return [];
  }
  try {
    var payload = await apiGet(
      "search?query=" + encodeURIComponent(q) + "&page=1&per_page=20",
      op, { kind: "search" }
    );
    var out = itemsFrom(payload);
    finishOp(op, "ok");
    return out;
  } catch (e) {
    finishOp(op, "error");
    return [];
  }
}

async function resolveAnime(metadata) {
  var op = createOp("resolveAnime", RESOLVE_BUDGET_MS, MAX_LOOKUP_HTTP);
  if (!metadata) {
    finishOp(op, "invalid");
    return null;
  }
  // Exact path: AniList id is the API's own id space. Verify via info/<id>
  // so a mirror answering for a different catalogue cannot fake a match.
  var wantedId = metadata.anilist_id ? Number(metadata.anilist_id) : 0;
  if (wantedId > 0) {
    try {
      var info = await apiGet("info/" + wantedId, op, { kind: "info" });
      var meta = info && info.data ? info.data : info;
      if (meta && meta.results && typeof meta.results === "object") meta = meta.results;
      // A missing upstream id is NOT an id-verified match.
      var gotId = meta && meta.id != null ? Number(meta.id) : 0;
      if (!(gotId > 0) || !isFinite(gotId) || gotId !== wantedId) {
        finishOp(op, "id_unverified");
        return null;
      }
      var m = toMatch(meta) || {
        provider_id: PROVIDER_ID, provider_anime_id: String(wantedId),
        anilist_id: wantedId, title: String(metadata.title || ""),
        season: null, format: metadata.format || null,
        release_year: metadata.release_year || null
      };
      // ID-verified: AniList assigns a distinct id per season entry, so the
      // caller's season (if any) describes this exact record.
      m.season = metadata.season || null;
      if (!m.title) m.title = String(metadata.title || "");
      finishOp(op, "ok");
      return m;
    } catch (e) {
      finishOp(op, "error");
      return null; // honest not-found; never guess another entry
    }
  }
  // No AniList id: title search with normalized exact-title matching.
  var hints = [metadata.title].concat(metadata.title_hints || []).filter(Boolean);
  var seenHint = {};
  try {
    for (var h = 0; h < hints.length && h < 2; h++) {
      var hint = String(hints[h]).trim();
      var hintKey = hint.toLowerCase();
      if (!hint || seenHint[hintKey]) continue;
      seenHint[hintKey] = 1;
      var payload = await apiGet(
        "search?query=" + encodeURIComponent(hint) + "&page=1&per_page=20",
        op, { kind: "search" }
      );
      var candidates = itemsFrom(payload);
      var hintNorm = normTitle(hint);
      var match = null;
      for (var i = 0; i < candidates.length; i++) {
        var candidate = candidates[i];
        if (normTitle(candidate.title) !== hintNorm) continue;
        // Year/format are hard filters when both sides state them.
        if (metadata.release_year && candidate.release_year &&
            Number(metadata.release_year) !== candidate.release_year) continue;
        if (metadata.format && candidate.format &&
            String(metadata.format).toLowerCase() !== String(candidate.format).toLowerCase()) continue;
        match = candidate;
        break;
      }
      if (match) {
        match.season = metadata.season || null;
        finishOp(op, "ok");
        return match;
      }
    }
  } catch (e) {
    finishOp(op, "error");
    return null;
  }
  finishOp(op, "not_found");
  return null;
}

function episodeOptions(providerName, ep, category, animeId) {
  var rawId = String((ep && (ep.id || ep.url)) || "");
  var slug = rawId.split("/").pop();
  if (!slug) slug = providerName + "-" + String(ep.number || "");
  return {
    provider: providerName,
    slug: slug,
    route: rawId.indexOf("watch/") === 0 ? rawId
      : ("watch/" + providerName + "/" + animeId + "/" + category + "/" + slug)
  };
}

// Merge the API's separate sub/dub lists into STILL's single episode shape:
// one entry per number, has_sub/has_dub accurate, per-audio server options
// carried (encoded) in the episode id for getStreams.
async function getEpisodes(anime) {
  var op = createOp("getEpisodes", EPISODES_BUDGET_MS, MAX_LOOKUP_HTTP);
  if (!anime || !anime.provider_anime_id) {
    finishOp(op, "invalid");
    return [];
  }
  var animeId = Number(anime.provider_anime_id);
  if (!isFinite(animeId)) {
    var m = String(anime.provider_anime_id).match(/\d+/);
    animeId = m ? Number(m[0]) : 0;
  }
  if (!animeId) {
    finishOp(op, "invalid");
    return [];
  }
  try {
    var payload = await apiGet("episodes/" + animeId, op, { kind: "episodes" });
    var unwrapped = payload && payload.results && payload.results.providers ? payload.results : payload;
    var providers = (unwrapped && unwrapped.providers) || {};
    var names = Object.keys(providers).sort(function (a, b) {
      return rankProvider(a) - rankProvider(b);
    });
    var byNumber = {}; // number -> {number,title,thumbnail,sub:[],dub:[]}
    var categories = ["sub", "dub"];
    for (var n = 0; n < names.length; n++) {
      var name = names[n];
      var entry = providers[name] || {};
      var lists = entry.episodes || entry;
      for (var c = 0; c < categories.length; c++) {
        var category = categories[c];
        var rows = Array.isArray(lists[category]) ? lists[category] : [];
        for (var r = 0; r < rows.length; r++) {
          var ep = rows[r];
          var number = Number(ep && (ep.number || ep.episode || ep.ep));
          if (!(number > 0) || !isFinite(number)) continue;
          var slot = byNumber[number];
          if (!slot) {
            slot = byNumber[number] = {
              number: number, title: "", thumbnail_url: null, sub: [], dub: []
            };
          }
          if (!slot.title) slot.title = String(ep.title || ("Episode " + number));
          if (!slot.thumbnail_url) slot.thumbnail_url = ep.image || ep.thumbnail || null;
          slot[category].push(episodeOptions(name, ep, category, animeId));
        }
      }
    }
    var numbers = Object.keys(byNumber).map(Number).sort(function (a, b) { return a - b; });
    var out = [];
    for (var k = 0; k < numbers.length; k++) {
      var numberValue = numbers[k];
      var item = byNumber[numberValue];
      // Keep this exact identifier format: existing cached episode ids and the
      // host/server selector contract depend on it.
      out.push({
        id: "miruro://episode/" + encodeURIComponent(JSON.stringify({
          animeId: animeId, number: numberValue, sub: item.sub, dub: item.dub
        })),
        number: numberValue,
        title: item.title || ("Episode " + numberValue),
        thumbnail_url: item.thumbnail_url,
        has_sub: item.sub.length > 0,
        has_dub: item.dub.length > 0,
        release_info: null
      });
    }
    finishOp(op, "ok");
    return out;
  } catch (e) {
    finishOp(op, "error");
    throw e;
  }
}

function decodeEpisode(episode) {
  var id = String((episode && episode.id) || "");
  var prefix = "miruro://episode/";
  if (id.indexOf(prefix) !== 0) return null;
  var payload = id.slice(prefix.length);
  if (!payload) return null;
  try {
    var parsed = JSON.parse(decodeURIComponent(payload));
    if (!parsed || !parsed.animeId) return null;
    return parsed;
  } catch (e) { return null; }
}

async function getServers(episode) {
  var parsed = decodeEpisode(episode);
  if (!parsed) return [];
  var out = [];
  var seen = {};
  var categories = ["sub", "dub"];
  for (var c = 0; c < categories.length; c++) {
    var category = categories[c];
    var rows = Array.isArray(parsed[category]) ? parsed[category].slice() : [];
    rows.sort(function (a, b) {
      return rankProvider(a.provider) - rankProvider(b.provider);
    });
    for (var i = 0; i < rows.length; i++) {
      var opt = rows[i];
      if (!opt || !opt.provider) continue;
      var id = opt.provider + ":" + category;
      if (seen[id]) continue;
      seen[id] = 1;
      out.push({
        id: id,
        name: opt.provider + " (" + category + ")",
        audio: category === "dub" ? "Dub" : "Sub"
      });
    }
  }
  return out;
}

function transportOf(stream, url) {
  var declared = String((stream && (stream.type || stream.format)) || "").toLowerCase();
  if (declared === "embed" || declared === "iframe" || declared === "html" || declared === "webview") return null;
  var path = String(url || "").split("?")[0].toLowerCase();
  if (path.slice(-5) === ".m3u8" || declared === "hls" || declared === "m3u8") return "hls";
  if (path.slice(-4) === ".mpd" || declared === "dash" || declared === "mpd") return "dash";
  if (path.slice(-4) === ".mp4" || declared === "mp4" || declared === "direct") return "mp4";
  return null;
}

// ---- subtitle normalization ---------------------------------------------------
var SUBTITLE_LANG_NAMES = {
  english: "en", spanish: "es", japanese: "ja", portuguese: "pt", french: "fr",
  german: "de", italian: "it", russian: "ru", chinese: "zh", korean: "ko",
  arabic: "ar", hindi: "hi", indonesian: "id", turkish: "tr", polish: "pl",
  dutch: "nl", vietnamese: "vi", thai: "th", malay: "ms", ukrainian: "uk",
  czech: "cs", danish: "da", finnish: "fi", greek: "el", hebrew: "he",
  hungarian: "hu", norwegian: "no", romanian: "ro", swedish: "sv", bulgarian: "bg",
  croatian: "hr", persian: "fa", bengali: "bn", tamil: "ta", telugu: "te",
  urdu: "ur", filipino: "tl", tagalog: "tl"
};
function canonicalLangCode(code) {
  return String(code).split("-").map(function (p, i) {
    if (i === 0) return p.toLowerCase();
    if (p.length === 2) return p.toUpperCase();
    if (p.length === 4) return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
    return p.toLowerCase();
  }).join("-");
}
function langFromCandidate(raw) {
  var s = String(raw || "").trim();
  if (!s) return null;
  var bare = s.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  var low = bare.toLowerCase();
  if (SUBTITLE_LANG_NAMES[low]) return SUBTITLE_LANG_NAMES[low];
  if (/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(bare)) return canonicalLangCode(bare);
  var first = low.split(/[\s_/]+/)[0];
  if (first && SUBTITLE_LANG_NAMES[first]) return SUBTITLE_LANG_NAMES[first];
  return null;
}
function inferSubtitleLanguage(rawLang, label) {
  return langFromCandidate(rawLang) || langFromCandidate(label)
    || String(rawLang || "").trim() || String(label || "").trim() || "und";
}
function subtitleFormatFromUrl(url) {
  var path = String(url || "").split(/[?#]/)[0].toLowerCase();
  var m = path.match(/\.(vtt|srt|ass|ssa|ttml|xml)$/);
  if (!m) return null;
  return m[1] === "xml" ? "ttml" : m[1];
}
function specificSubtitleFormat(declared) {
  var d = String(declared || "").trim().toLowerCase();
  if (!d || d === "captions" || d === "caption" || d === "subtitles" || d === "subtitle") return null;
  if (d.indexOf("vtt") > -1) return "vtt";
  if (d.indexOf("srt") > -1) return "srt";
  if (d.indexOf("ssa") > -1) return "ssa";
  if (d.indexOf("ass") > -1) return "ass";
  if (d.indexOf("ttml") > -1) return "ttml";
  if (d === "xml") return "ttml";
  return null;
}
function normalizeSubtitleFormat(sub) {
  if (!sub || typeof sub !== "object") return subtitleFormatFromUrl(sub || "");
  var declared = sub.format || sub.type || sub.mime || sub.mimeType || "";
  return specificSubtitleFormat(declared) || subtitleFormatFromUrl(sub.url || sub.file || "");
}
function appendSubtitle(out, seen, sub) {
  if (!sub || typeof sub !== "object") return;
  var kind = String(sub.kind || "").trim().toLowerCase();
  if (kind && !SUBTITLE_KIND_ALLOWED[kind]) return;
  var url = String(sub.url || sub.file || "");
  if (!/^https:\/\//i.test(url)) return;
  var label = String(sub.label || sub.title || sub.language || sub.lang || sub.srclang || "Subtitle");
  var cleanUrl = url.split("#")[0];
  var key = cleanUrl + "\n" + label;
  if (seen[key]) return;
  seen[key] = 1;
  var track = {
    url: cleanUrl,
    language: inferSubtitleLanguage(sub.language || sub.lang || sub.srclang || "", label),
    label: label,
    format: normalizeSubtitleFormat(sub),
    is_default: !!(sub.isDefault || sub.is_default || sub.default)
  };
  // Preserve an explicit forced marker without guessing one from the label.
  if (sub.isForced || sub.is_forced || sub.forced) track.is_forced = true;
  out.push(track);
}
function collectSourceSubtitles(out, seen, src) {
  if (!src || typeof src !== "object") return;
  var list;
  var i;
  if (Array.isArray(src.subtitles)) {
    list = src.subtitles;
    for (i = 0; i < list.length; i++) appendSubtitle(out, seen, list[i]);
  }
  // An empty subtitles [] never prevents tracks from being collected.
  if (Array.isArray(src.tracks)) {
    list = src.tracks;
    for (i = 0; i < list.length; i++) appendSubtitle(out, seen, list[i]);
  }
}
function streamHeaders(stream, globalReferer) {
  var headers = [];
  var seenReferer = false;
  var raw = stream.headers && typeof stream.headers === "object" ? stream.headers : {};
  var names = Object.keys(raw);
  for (var i = 0; i < names.length; i++) {
    var name = names[i];
    var lower = String(name).toLowerCase();
    if (FORBIDDEN_HEADERS[lower]) continue;
    if (lower === "referer") seenReferer = true;
    headers.push({ name: String(name), value: String(raw[name]) });
  }
  var referer = stream.referer || globalReferer;
  if (referer && !seenReferer) headers.push({ name: "Referer", value: String(referer) });
  return headers;
}
function streamHeaderKey(headers) {
  var parts = [];
  for (var i = 0; i < headers.length; i++) parts.push(headers[i].name.toLowerCase() + ":" + headers[i].value);
  return parts.join("\n");
}
function streamExpiry(stream, now) {
  var raw = null;
  if (stream && stream.expires_at_ms != null) raw = stream.expires_at_ms;
  else if (stream && stream.expiresAtMs != null) raw = stream.expiresAtMs;
  if (raw == null) return { valid: true, value: null };
  var n = Number(raw);
  if (!isFinite(n) || n <= 0) return { valid: true, value: null };
  if (n <= now) return { valid: false, value: null };
  return { valid: true, value: Math.floor(n) };
}
function sortByQuality(out, wantedHeight) {
  if (!wantedHeight || out.length < 2) return out;
  var decorated = [];
  for (var i = 0; i < out.length; i++) {
    var mm = String(out[i].quality).match(QUALITY_RE);
    var h = mm ? Number(mm[1]) : 0;
    decorated.push({ s: out[i], i: i, score: h ? Math.abs(h - wantedHeight) : 10000 });
  }
  decorated.sort(function (a, b) { return a.score - b.score || a.i - b.i; });
  var sorted = [];
  for (var j = 0; j < decorated.length; j++) sorted.push(decorated[j].s);
  return sorted;
}
function mapStreams(payload, wantedHeight) {
  var data = payload && payload.results && typeof payload.results === "object" ? payload.results : payload;
  var streams = [];
  if (Array.isArray(data)) streams = data;
  else if (Array.isArray(data && data.streams)) streams = data.streams;
  else if (data && data.bestStream && data.bestStream.url) streams = [data.bestStream].concat(data.streams || []);
  else if (data && data.stream && data.stream.url) streams = [data.stream];
  // Merge subtitles AND tracks at every level: an empty [] in one must
  // never shadow a populated sibling (payload, unwrapped data, or stream).
  var responseSubtitles = [];
  var responseSeen = {};
  collectSourceSubtitles(responseSubtitles, responseSeen, payload);
  if (data !== payload) collectSourceSubtitles(responseSubtitles, responseSeen, data);
  var globalReferer = (data && (data.referer || data.referrer))
    || (payload && (payload.referer || payload.referrer)) || null;
  var out = [];
  var indexByKey = {};
  var seenByKey = {};
  var now = Date.now();
  for (var i = 0; i < streams.length; i++) {
    var stream = streams[i];
    if (!stream || typeof stream !== "object") continue;
    // Keep query parameters intact; only fragments are stripped.
    var url = String(stream.url || stream.file || "").split("#")[0];
    if (!/^https:\/\//i.test(url)) continue;
    var transport = transportOf(stream, url);
    if (!transport) continue; // drop embed/html entries: STILL is native-only
    var expiry = streamExpiry(stream, now);
    if (!expiry.valid) continue;
    var quality = String(stream.quality || stream.label || stream.resolution || "Adaptive");
    var headers = streamHeaders(stream, globalReferer);
    // Stream-specific subtitles come first, then response-level ones; an
    // empty list at either level never shadows the other.
    var mergedSubtitles = [];
    var mergedSeen = {};
    collectSourceSubtitles(mergedSubtitles, mergedSeen, stream);
    for (var rs = 0; rs < responseSubtitles.length; rs++) {
      var responseSub = responseSubtitles[rs];
      var responseKey = responseSub.url + "\n" + responseSub.label;
      if (!mergedSeen[responseKey]) {
        mergedSeen[responseKey] = 1;
        mergedSubtitles.push(responseSub);
      }
    }
    // Deduplicate identical playback configurations, but keep same-URL
    // entries that differ by transport/quality/headers. Merge subtitles from
    // an exact duplicate instead of silently losing them.
    var configKey = url + "\n" + transport + "\n" + quality + "\n" + streamHeaderKey(headers);
    var existing = indexByKey[configKey];
    if (existing) {
      var existingSeen = seenByKey[configKey];
      for (var s = 0; s < mergedSubtitles.length; s++) {
        var extra = mergedSubtitles[s];
        var extraKey = extra.url + "\n" + extra.label;
        if (!existingSeen[extraKey]) {
          existingSeen[extraKey] = 1;
          existing.subtitles.push(extra);
        }
      }
      continue;
    }
    var entry = {
      url: url,
      transport: transport,
      audio: "", // filled by caller (requested category)
      server_id: null,
      server_name: null,
      quality: quality,
      headers: headers,
      subtitles: mergedSubtitles,
      expires_at_ms: expiry.value,
      refresh_token: null,
      can_refresh: false
    };
    indexByKey[configKey] = entry;
    seenByKey[configKey] = mergedSeen;
    out.push(entry);
  }
  return sortByQuality(out, wantedHeight);
}

function watchPaths(episode, option) {
  var provider = encodeURIComponent(option.provider);
  var slug = encodeURIComponent(option.slug);
  var category = encodeURIComponent(episode.category);
  var animeId = encodeURIComponent(episode.animeId);
  var watch = String(option.route || "");
  if (!/^watch\/[a-z0-9_-]+\//i.test(watch)) {
    watch = "watch/" + option.provider + "/" + episode.animeId + "/" + episode.category + "/" + option.slug;
  }
  var candidates = [
    watch,
    "stream?provider=" + provider + "&anilistId=" + animeId + "&category=" + category +
      "&slug=" + slug + "&quality=" + encodeURIComponent(qualityPreference()),
    "sources?episodeId=" + encodeURIComponent(watch) + "&provider=" + provider +
      "&anilistId=" + animeId + "&category=" + category
  ];
  // Deduplicate equivalent candidate routes while preserving first-seen order.
  var out = [];
  var seen = {};
  for (var i = 0; i < candidates.length; i++) {
    if (seen[candidates[i]]) continue;
    seen[candidates[i]] = 1;
    out.push(candidates[i]);
  }
  return out;
}

function requestedQualityHeight(preferences) {
  var height = ensureState().qualityHeight;
  var raw = preferences && preferences.preferred_quality;
  if (raw != null && String(raw).trim() !== "" && String(raw).toLowerCase() !== "auto") {
    var parsed = qualityHeightOf(raw);
    if (parsed) height = parsed;
  }
  return height;
}

async function getStreams(episode, preferences) {
  var op = createOp("getStreams", STREAM_BUDGET_MS, MAX_STREAM_HTTP);
  var parsed = decodeEpisode(episode);
  if (!parsed || !episode) {
    finishOp(op, "invalid_episode");
    return [];
  }
  var prefs = preferences || {};
  var audioRaw = String(prefs.audio || "sub").toLowerCase();
  var category = audioRaw === "dub" || audioRaw === "en" || audioRaw === "english" ? "dub" : "sub";
  // Never substitute the other audio track: host enforces this too, but we
  // must not even attempt it.
  if (category === "sub" && episode.has_sub === false) {
    finishOp(op, "audio_unavailable");
    return [];
  }
  if (category === "dub" && episode.has_dub === false) {
    finishOp(op, "audio_unavailable");
    return [];
  }
  var options = Array.isArray(parsed[category]) ? parsed[category].slice() : [];
  // Honor an explicit server pick first, then configured provider priority.
  var wantedServer = prefs.server_id ? String(prefs.server_id) : "";
  var wantProvider = wantedServer ? wantedServer.split(":")[0] : "";
  options.sort(function (a, b) {
    var ap = a && a.provider ? a.provider : "";
    var bp = b && b.provider ? b.provider : "";
    if (wantProvider) {
      var aw = ap === wantProvider ? 0 : 1;
      var bw = bp === wantProvider ? 0 : 1;
      if (aw !== bw) return aw - bw;
    }
    return rankProvider(ap) - rankProvider(bp);
  });
  // Deduplicate identical server options before applying the server bound.
  var uniqueOptions = [];
  var seenOptions = {};
  for (var u = 0; u < options.length; u++) {
    var candidate = options[u];
    if (!candidate || !candidate.provider) continue;
    var optionKey = String(candidate.provider) + "\n" + String(candidate.route || "") +
      "\n" + String(candidate.slug || "");
    if (seenOptions[optionKey]) continue;
    seenOptions[optionKey] = 1;
    uniqueOptions.push(candidate);
  }
  options = uniqueOptions;
  var attempts = Math.min(options.length, maxAttempts());
  var wantedHeight = requestedQualityHeight(prefs);
  try {
    for (var i = 0; i < attempts; i++) {
      if (Date.now() >= op.deadline) {
        noteTimeout(op, "operation_deadline");
        break;
      }
      var option = options[i];
      if (!option || !option.provider) continue;
      op.serverAttempts++;
      // Fair per-server slice of the remaining operation budget: a dead/slow
      // first server cannot consume the whole operation's fallback budget.
      var serverBudget = Math.floor(remainingMs(op) / (attempts - i));
      if (serverBudget < MIN_REQUEST_MS) {
        noteTimeout(op, "operation_deadline");
        break;
      }
      var serverDeadline = Date.now() + serverBudget;
      var epRef = { animeId: parsed.animeId, category: category };
      var paths = watchPaths(epRef, option);
      var stopAll = false;
      for (var p = 0; p < paths.length; p++) {
        if (Date.now() >= serverDeadline) break;
        if (op.http >= op.maxHttp) {
          noteTimeout(op, "request_budget");
          stopAll = true;
          break;
        }
        op.routeAttempts++;
        try {
          // Stream route payloads are deliberately never cached: no signed or
          // expiring media URL is replayed from this layer.
          var payload = await apiGet(paths[p], op, {
            kind: "streams",
            noStore: true,
            attemptDeadline: serverDeadline
          });
          var mapped = mapStreams(payload, wantedHeight);
          if (mapped.length) {
            var serverId = option.provider + ":" + category;
            for (var s = 0; s < mapped.length; s++) {
              mapped[s].audio = category;
              mapped[s].server_id = serverId;
              mapped[s].server_name = option.provider;
            }
            finishOp(op, "ok");
            return mapped;
          }
        } catch (e) {
          if (e && e.stopOperation) {
            noteTimeout(op,
              e.kind === "host_rate_limit" || e.kind === "rate_limit" ? "rate_limited" :
                (e.kind === "access_denied" || e.kind === "permission" ? "access_denied" : "blocked"));
            finishOp(op, e.kind || "error");
            return [];
          }
          if (e && (e.kind === "rate_limit" || e.kind === "host_rate_limit")) {
            noteTimeout(op, "rate_limited");
            finishOp(op, e.kind);
            return [];
          }
          if (e && e.kind === "cooldown") {
            noteTimeout(op, "mirror_cooldown");
            stopAll = true;
            break;
          }
          // Transient route failure: move on to the next route/server.
        }
      }
      if (stopAll) break;
    }
    finishOp(op, "empty");
    return [];
  } catch (e) {
    finishOp(op, "error");
    return [];
  }
}

async function getSubtitles(stream) {
  return (stream && Array.isArray(stream.subtitles)) ? stream.subtitles : [];
}

function getSettings() {
  return [
    {
      key: "providerOrder",
      label: "Server priority",
      description: "Comma-separated Miruro server ids in preferred order. Unlisted servers still run afterwards.",
      type: "text",
      default_json: "\"bee,bonk,hop,kiwi,pewe,ally,nun,bun,twin,cog,moo,sun,knob,telli\"",
      options: []
    },
    {
      key: "maxServers",
      label: "Maximum servers tried",
      description: "Bounded fallback: stop after this many servers fail to return a native stream.",
      type: "enum",
      default_json: "\"5\"",
      options: [
        { value: "3", label: "3 servers" },
        { value: "5", label: "5 servers" },
        { value: "8", label: "8 servers" }
      ]
    },
    {
      key: "qualityPreference",
      label: "Preferred quality",
      description: "Order returned variants closest to this height first. Adaptive playlists are unaffected.",
      type: "enum",
      default_json: "\"auto\"",
      options: [
        { value: "auto", label: "Automatic" },
        { value: "1080p", label: "1080p" },
        { value: "720p", label: "720p" },
        { value: "480p", label: "480p" },
        { value: "360p", label: "360p" }
      ]
    }
  ];
}

function getDiagnostics() {
  var st = ensureState();
  var last = null;
  if (st.lastDiagnostics) {
    last = {};
    for (var k in st.lastDiagnostics) {
      if (Object.prototype.hasOwnProperty.call(st.lastDiagnostics, k)) last[k] = st.lastDiagnostics[k];
    }
  }
  var recent = [];
  for (var i = 0; i < st.diagnostics.length; i++) {
    var row = st.diagnostics[i];
    var copy = {};
    for (var key in row) {
      if (Object.prototype.hasOwnProperty.call(row, key)) copy[key] = row[key];
    }
    recent.push(copy);
  }
  return { last: last, recent: recent };
}

function dispose() {
  if (state) {
    state.cache.clear();
    state.inflight.clear();
    state.mirrorHealth = {};
    state.diagnostics = [];
    state.lastDiagnostics = null;
  }
  state = null;
}

export default {
  initialize: initialize,
  searchAnime: searchAnime,
  resolveAnime: resolveAnime,
  getEpisodes: getEpisodes,
  getServers: getServers,
  getStreams: getStreams,
  getSubtitles: getSubtitles,
  getSettings: getSettings,
  getDiagnostics: getDiagnostics,
  dispose: dispose
};
