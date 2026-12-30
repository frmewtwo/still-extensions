// Deterministic resilience / performance-regression tests for Miruro v1.0.3.
// All network time is simulated through the STILL bridge and a mocked Date
// clock, so timeouts, cooldowns, TTLs and expiry are exact and instant.
import { test, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

const T0 = 1_800_000_000_000;
const HEALTH_KEY = "miruro.mirrorHealth.v1";
const HOSTS = {
  hiyori: "api.hiyori.tv",
  zenos: "miruro.zenos.my.id",
  neo: "www.neoanime.tv"
};
const ALL_HOSTS = Object.values(HOSTS);

const realWarn = console.warn;
let activeEnv = null;

globalThis.__still = {
  sdkVersion: "1.0.0",
  fetch: async () => { throw new Error("fetch not configured"); },
  crypto: { sha256: () => "0".repeat(64), base64Encode: (s) => s, base64Decode: (s) => s },
  storage: { get: () => null, set: () => true, remove: () => {} },
  settings: {}
};

const { default: miruro } = await import("../providers/miruro.js");

afterEach(() => {
  miruro.dispose();
  mock.timers.reset();
  console.warn = realWarn;
  activeEnv = null;
});

function response(body, opts = {}) {
  const status = opts.status == null ? 200 : opts.status;
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const headers = {};
  for (const key of Object.keys(opts.headers || {})) headers[key.toLowerCase()] = String(opts.headers[key]);
  return {
    ok: status >= 200 && status < 300,
    status,
    url: opts.url || "",
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => text,
    json: async () => JSON.parse(text)
  };
}

function parseUrl(url) {
  const u = new URL(String(url));
  return {
    host: u.host,
    path: u.pathname.replace(/^\//, "") + u.search,
    searchParams: u.searchParams
  };
}

function hang(init) {
  mock.timers.tick(Number(init && init.timeoutMs) || 0);
  const err = new Error("Network timeout");
  err.code = "NetworkTimeout";
  throw err;
}

function makeEnv(handler, opts = {}) {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: opts.now == null ? T0 : opts.now });
  const storageMap = new Map(Object.entries(opts.storageSeed || {}));
  const logs = [];
  console.warn = (...args) => { logs.push(args.map(String).join(" ")); };
  const calls = [];
  globalThis.__still.fetch = (url, init = {}) => {
    const parsed = parseUrl(url);
    const call = {
      url: String(url),
      host: parsed.host,
      path: parsed.path,
      params: parsed.searchParams,
      timeoutMs: init.timeoutMs,
      headers: init.headers
    };
    calls.push(call);
    return Promise.resolve().then(() => handler(call, init, calls.length - 1));
  };
  globalThis.__still.storage = {
    get: (key) => (storageMap.has(String(key)) ? storageMap.get(String(key)) : null),
    set: (key, value) => { storageMap.set(String(key), String(value)); return true; },
    remove: (key) => { storageMap.delete(String(key)); return true; }
  };
  globalThis.__still.settings = opts.settings || {};
  miruro.dispose();
  const env = {
    calls,
    logs,
    storageMap,
    async initialize(settings = opts.settings || {}, sdkVersion = "1.0.0") {
      globalThis.__still.settings = settings;
      return miruro.initialize({
        sdkVersion,
        extensionId: "still.miruro",
        extensionVersion: "1.0.3",
        settings
      });
    }
  };
  activeEnv = env;
  return env;
}

async function start(handler, opts = {}) {
  const env = makeEnv(handler, opts);
  await env.initialize(opts.settings || {});
  return env;
}

function catalogBody(kind, urlParams) {
  if (kind === "search") {
    const q = urlParams.get("query") || "Query";
    const id = 1000 + (q.length % 17);
    return { results: [{ id, title: { english: q, romaji: q }, format: "TV", seasonYear: 2024 }] };
  }
  if (kind === "info") {
    const id = Number(String(urlParams.path || "").match(/info\/(\d+)/)?.[1] || 20);
    return { id, title: { english: "Title " + id }, format: "TV", seasonYear: 2024 };
  }
  if (kind === "episodes") {
    const id = Number(String(urlParams.path || "").match(/episodes\/(\d+)/)?.[1] || 20);
    return {
      providers: {
        bee: { episodes: { sub: [{ id: `watch/bee/${id}/sub/bee-1`, number: 1, title: "Episode 1" }], dub: [] } },
        sun: { episodes: { sub: [{ id: `watch/sun/${id}/sub/sun-1`, number: 1, title: "Episode 1" }], dub: [] } }
      }
    };
  }
  return {};
}

function genericHandler(call, init) {
  const { path, params } = call;
  if (path.startsWith("search?")) return response(catalogBody("search", params));
  if (path.startsWith("info/")) return response(catalogBody("info", { path }));
  if (path.startsWith("episodes/")) return response(catalogBody("episodes", { path }));
  if (path.startsWith("watch/")) {
    const id = Number(String(path).split("/")[2] || 20);
    return response({
      streams: [{
        url: `https://cdn.example/${id}/master.m3u8?token=ok&sig=1`,
        type: "hls",
        quality: "1080p",
        headers: { Referer: "https://ref.example/" }
      }]
    });
  }
  return response({}, { status: 404 });
}

function optsFor(providers, animeId = 20, category = "sub", number = 1) {
  const list = [];
  for (const provider of providers) {
    list.push({
      provider,
      slug: `${provider}-${number}`,
      route: `watch/${provider}/${animeId}/${category}/${provider}-${number}`
    });
  }
  return list;
}

function episodeFor({ animeId = 20, number = 1, sub = [], dub = [], hasSub, hasDub } = {}) {
  return {
    id: "miruro://episode/" + encodeURIComponent(JSON.stringify({ animeId, number, sub, dub })),
    number,
    title: "Episode " + number,
    thumbnail_url: null,
    has_sub: hasSub == null ? sub.length > 0 : hasSub,
    has_dub: hasDub == null ? dub.length > 0 : hasDub,
    release_info: null
  };
}

test("healthy mirror: one request to primary, clean diagnostics, no logs", async () => {
  const env = await start(genericHandler);
  const res = await miruro.searchAnime("Naruto");
  assert.equal(res.length, 1);
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].host, HOSTS.hiyori);
  const diag = miruro.getDiagnostics();
  assert.equal(diag.last.operation, "searchAnime");
  assert.equal(diag.last.http_requests, 1);
  assert.equal(diag.last.mirror_attempts, 1);
  assert.equal(diag.last.cache_misses, 1);
  assert.equal(diag.last.cache_hits, 0);
  assert.equal(diag.last.outcome, "ok");
  assert.equal(diag.last.timeout, null);
  assert.equal(env.logs.length, 0, "healthy single-request op should not log");
});

test("slow mirror latency EWMA deprioritizes the slow host", async () => {
  const env = await start((call, init) => {
    if (call.host === HOSTS.hiyori) mock.timers.tick(4000);
    else mock.timers.tick(30);
    return response(catalogBody("search", call.params));
  });
  const t1 = Date.now();
  const r1 = await miruro.searchAnime("slow-one");
  assert.equal(Date.now() - t1, 4000);
  assert.equal(r1.length, 1);
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].host, HOSTS.hiyori);

  const t2 = Date.now();
  const r2 = await miruro.searchAnime("slow-two");
  assert.equal(Date.now() - t2, 30);
  assert.equal(r2.length, 1);
  assert.equal(env.calls.length, 2);
  assert.equal(env.calls[1].host, HOSTS.zenos, "slow learned mirror must be deprioritized");

  const r3 = await miruro.searchAnime("slow-three");
  assert.equal(r3.length, 1);
  assert.equal(env.calls[2].host, HOSTS.zenos);
});

test("down mirror: cooldown, persisted learning across re-init, automatic recovery", async () => {
  let hiyoriHealthy = false;
  const env = await start((call) => {
    if (call.host === HOSTS.hiyori) {
      mock.timers.tick(5);
      if (!hiyoriHealthy) return response({}, { status: 503 });
      return response(catalogBody("search", call.params));
    }
    mock.timers.tick(10);
    return response(catalogBody("search", call.params));
  });

  const r1 = await miruro.searchAnime("down-one");
  assert.equal(r1.length, 1);
  assert.deepEqual(env.calls.map((c) => c.host), [HOSTS.hiyori, HOSTS.zenos]);

  const r2 = await miruro.searchAnime("down-two");
  assert.equal(r2.length, 1);
  assert.equal(env.calls.length, 3);
  assert.equal(env.calls[2].host, HOSTS.zenos, "cooled-down mirror must be skipped");

  assert.ok(env.storageMap.has(HEALTH_KEY), "mirror health must persist through SDK storage");
  const stored = JSON.parse(env.storageMap.get(HEALTH_KEY));
  assert.ok(Object.keys(stored.hosts).every((h) => ALL_HOSTS.includes(String(h).replace(/^https:\/\//, ""))), "only declared hosts persisted");
  assert.ok(stored.hosts["https://api.hiyori.tv"].cooldownUntil > Date.now());

  // Simulate runtime recreation (context eviction): warm-memory state is gone,
  // but persisted health must keep the down mirror skipped.
  miruro.dispose();
  await env.initialize({});
  const r3 = await miruro.searchAnime("down-three");
  assert.equal(r3.length, 1);
  assert.equal(env.calls.length, 4);
  assert.equal(env.calls[3].host, HOSTS.zenos);

  // After cooldown elapses, the next REAL operation probes the mirror first
  // and marks it healthy again. No standalone health-check request is sent.
  mock.timers.tick(6000);
  miruro.dispose();
  await env.initialize({});
  hiyoriHealthy = true;
  const callsBeforeRecovery = env.calls.length;
  const r4 = await miruro.searchAnime("down-recovered");
  assert.equal(r4.length, 1);
  assert.equal(env.calls.length, callsBeforeRecovery + 1, "recovery probe is the real operation request");
  assert.equal(env.calls[env.calls.length - 1].host, HOSTS.hiyori);
  const healed = JSON.parse(env.storageMap.get(HEALTH_KEY)).hosts["https://api.hiyori.tv"];
  assert.equal(healed.failures, 0);
  assert.equal(healed.lastKind, "ok");
});

test("429 Retry-After: host cooldown respected, fallback works, recovery after wait", async () => {
  let hiyoriHealthy = false;
  const env = await start((call) => {
    if (call.host === HOSTS.hiyori) {
      mock.timers.tick(1);
      if (!hiyoriHealthy) {
        return response({}, { status: 429, headers: { "Retry-After": "120" } });
      }
      return response(catalogBody("search", call.params));
    }
    mock.timers.tick(10);
    return response(catalogBody("search", call.params));
  });

  const r1 = await miruro.searchAnime("rl-one");
  assert.equal(r1.length, 1);
  assert.deepEqual(env.calls.map((c) => c.host), [HOSTS.hiyori, HOSTS.zenos]);

  assert.equal((await miruro.searchAnime("rl-two")).length, 1);
  assert.equal(env.calls.length, 3);
  assert.equal(env.calls[2].host, HOSTS.zenos);

  mock.timers.tick(119000);
  assert.equal((await miruro.searchAnime("rl-three")).length, 1);
  assert.equal(env.calls.length, 4);
  assert.equal(env.calls[3].host, HOSTS.zenos, "Retry-After must be honored for the full window");

  mock.timers.tick(2000);
  hiyoriHealthy = true;
  assert.equal((await miruro.searchAnime("rl-four")).length, 1);
  assert.equal(env.calls.length, 5);
  assert.equal(env.calls[4].host, HOSTS.hiyori, "mirror becomes eligible after Retry-After");
});

test("host RateLimited stops the operation without extra retries", async () => {
  const env = await start(() => {
    const err = new Error("HTTP 429 received; retry after 45s");
    err.code = "RateLimited";
    throw err;
  });
  const ep = episodeFor({ sub: optsFor(["bee"]) });
  const streams = await miruro.getStreams(ep, { audio: "sub" });
  assert.deepEqual(streams, []);
  assert.equal(env.calls.length, 1, "must stop after host-level rate limit");
  const diag = miruro.getDiagnostics().last;
  assert.equal(diag.http_requests, 1);
  assert.equal(diag.timeout, "rate_limited");
  assert.equal(diag.outcome, "host_rate_limit");
  const stored = JSON.parse(env.storageMap.get(HEALTH_KEY));
  assert.ok(stored.hosts["https://api.hiyori.tv"].cooldownUntil > Date.now());
});

test("malformed payloads classified, fall back by route, and failures are never cached", async () => {
  const env = await start((call) => {
    if (call.path.startsWith("watch/")) return response("<html>bad gateway page</html>");
    if (call.path.startsWith("stream?")) {
      return response({ streams: [{ url: "https://cdn.example/good.m3u8", type: "hls", quality: "1080p" }] });
    }
    return response({}, { status: 404 });
  });
  const ep = episodeFor({ sub: optsFor(["bee"]) });
  const streams = await miruro.getStreams(ep, { audio: "sub" });
  assert.equal(streams.length, 1);
  assert.equal(streams[0].url, "https://cdn.example/good.m3u8");
  // watch route tried on all three mirrors, then stream route on the first.
  assert.equal(env.calls.length, 4);
  assert.deepEqual(env.calls.slice(0, 3).map((c) => c.host), [HOSTS.hiyori, HOSTS.zenos, HOSTS.neo]);
  const d1 = miruro.getDiagnostics().last;
  assert.equal(d1.outcome, "ok");
  assert.equal(d1.http_requests, 4);
  assert.equal(d1.timeout, null);

  const streams2 = await miruro.getStreams(ep, { audio: "sub" });
  assert.equal(streams2.length, 1);
  assert.equal(env.calls.length, 8, "stream payload was not replayed from cache");

  const failed1 = await miruro.searchAnime("malformed-search");
  const failed2 = await miruro.searchAnime("malformed-search");
  assert.deepEqual(failed1, []);
  assert.deepEqual(failed2, []);
  assert.equal(env.calls.length, 14, "malformed search is retried, never cached");
});

test("operation deadline + remaining-time-aware request timeouts", async () => {
  const env = await start((call, init) => hang(init));
  const ep = episodeFor({ sub: optsFor(["bee"]) });

  const t0 = Date.now();
  const streams = await miruro.getStreams(ep, { audio: "sub" });
  const elapsed = Date.now() - t0;
  assert.deepEqual(streams, []);
  assert.equal(elapsed, 12000, "operation must stop at its own deadline");
  assert.deepEqual(env.calls.map((c) => c.timeoutMs), [8000, 3300, 700]);
  const diag = miruro.getDiagnostics().last;
  assert.equal(diag.http_requests, 3);
  assert.equal(diag.timeout, "request_timeout");
  assert.equal(diag.outcome, "empty");

  // Clear cooldowns, then check the lookup budget (9000 ms) as well.
  mock.timers.tick(60000);
  const before = env.calls.length;
  const s0 = Date.now();
  const found = await miruro.searchAnime("deadline-search");
  assert.deepEqual(found, []);
  assert.equal(Date.now() - s0, 9000);
  const lookupCalls = env.calls.slice(before);
  assert.deepEqual(lookupCalls.map((c) => c.timeoutMs), [7600, 700, 700]);
  assert.equal(miruro.getDiagnostics().last.timeout, "request_timeout");
});

test("retry bounds: stream HTTP cap applies before unbounded route/server amplification", async () => {
  const env = await start((call) => {
    if (call.path.startsWith("watch/") || call.path.startsWith("stream?") || call.path.startsWith("sources?")) {
      return response({}, { status: 404 });
    }
    return genericHandler(call);
  });
  const ep = episodeFor({ sub: optsFor(["bee", "bonk", "hop", "kiwi", "pewe"]) });
  const streams = await miruro.getStreams(ep, { audio: "sub" });
  assert.deepEqual(streams, []);
  assert.equal(env.calls.length, 18, "MAX_STREAM_HTTP must cap the degraded path");
  assert.equal(new Set(env.calls.map((c) => c.host + "\n" + c.path)).size, 18, "no duplicate host+route");
  const diag = miruro.getDiagnostics().last;
  assert.equal(diag.http_requests, 18);
  assert.equal(diag.timeout, "request_budget");
  assert.equal(diag.outcome, "empty");
  assert.ok(diag.server_attempts <= 5);

  // maxServers still bounds server attempts on its own.
  const env2 = await start((call) => {
    if (call.path.startsWith("watch/") || call.path.startsWith("stream?") || call.path.startsWith("sources?")) {
      return response({}, { status: 404 });
    }
    return genericHandler(call);
  }, { settings: { maxServers: "1" } });
  const ep3 = episodeFor({ sub: optsFor(["bee", "bonk", "hop"]) });
  assert.deepEqual(await miruro.getStreams(ep3, { audio: "sub" }), []);
  assert.equal(env2.calls.length, 9);
  assert.equal(miruro.getDiagnostics().last.server_attempts, 1);
});

test("route deduplication: duplicate episode options do not repeat mirror+route work", async () => {
  const env = await start((call) => {
    if (call.path.startsWith("watch/") || call.path.startsWith("stream?") || call.path.startsWith("sources?")) {
      return response({}, { status: 404 });
    }
    return genericHandler(call);
  });
  const duplicated = optsFor(["bee"]);
  const ep = episodeFor({ sub: duplicated.concat(duplicated.map((o) => ({ ...o }))) });
  assert.deepEqual(await miruro.getStreams(ep, { audio: "sub" }), []);
  assert.equal(env.calls.length, 9, "one deduped server x 3 routes x 3 mirrors");
  assert.equal(new Set(env.calls.map((c) => c.host + "\n" + c.path)).size, env.calls.length);
});

test("in-flight dedupe: concurrent identical lookups coalesce; cleanup after failure", async () => {
  let phase = "ok";
  const env = await start((call) => {
    if (phase === "ok") return response(catalogBody("search", call.params));
    return response({}, { status: 500 });
  });

  const [a, b] = await Promise.all([miruro.searchAnime("Naruto"), miruro.searchAnime("Naruto")]);
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
  assert.equal(env.calls.length, 1, "second concurrent search shares the first request");
  const recent = miruro.getDiagnostics().recent;
  assert.ok(recent.some((d) => d.coalesced_requests === 1));

  // Failure path: coalesced op fails, in-flight entry is removed, and the
  // failure itself is not cached once mirror cooldowns expire.
  phase = "fail";
  const [c, d] = await Promise.all([miruro.searchAnime("fail-coalesce"), miruro.searchAnime("fail-coalesce")]);
  assert.deepEqual(c, []);
  assert.deepEqual(d, []);
  assert.equal(env.calls.length, 4, "one shared failed lookup across 3 mirrors");
  const failedDiag = miruro.getDiagnostics().recent.filter((x) => x.outcome === "error");
  assert.ok(failedDiag.some((x) => x.coalesced_requests === 1));

  mock.timers.tick(60000);
  phase = "ok";
  const ok = await miruro.searchAnime("fail-coalesce");
  assert.equal(ok.length, 1);
  assert.equal(env.calls.length, 5, "fresh request after failed in-flight entry was cleaned up");
});

test("cache TTLs: search 60s, info 300s, episodes 300s, with expiry-aware invalidation", async () => {
  const env = await start(genericHandler);

  assert.equal((await miruro.searchAnime("ttl-search")).length, 1);
  assert.equal(env.calls.length, 1);
  assert.equal((await miruro.searchAnime("ttl-search")).length, 1);
  assert.equal(env.calls.length, 1);
  assert.equal(miruro.getDiagnostics().last.cache_hits, 1);
  mock.timers.tick(59999);
  await miruro.searchAnime("ttl-search");
  assert.equal(env.calls.length, 1);
  mock.timers.tick(2);
  await miruro.searchAnime("ttl-search");
  assert.equal(env.calls.length, 2, "search cache expires after 60s");

  const beforeInfo = env.calls.length;
  assert.ok(await miruro.resolveAnime({ anilist_id: 20, title: "Title 20", season: 1 }));
  assert.equal(env.calls.length, beforeInfo + 1);
  mock.timers.tick(299999);
  assert.ok(await miruro.resolveAnime({ anilist_id: 20, title: "Title 20", season: 1 }));
  assert.equal(env.calls.length, beforeInfo + 1, "info cache lives 300s");
  mock.timers.tick(2);
  assert.ok(await miruro.resolveAnime({ anilist_id: 20, title: "Title 20", season: 1 }));
  assert.equal(env.calls.length, beforeInfo + 2, "expired info is refetched");

  const beforeEp = env.calls.length;
  assert.equal((await miruro.getEpisodes({ provider_anime_id: "20" })).length, 1);
  assert.equal(env.calls.length, beforeEp + 1);
  mock.timers.tick(299999);
  assert.equal((await miruro.getEpisodes({ provider_anime_id: "20" })).length, 1);
  assert.equal(env.calls.length, beforeEp + 1, "episodes cache lives 300s");
  mock.timers.tick(2);
  assert.equal((await miruro.getEpisodes({ provider_anime_id: "20" })).length, 1);
  assert.equal(env.calls.length, beforeEp + 2, "expired episodes are refetched");
});

test("cache eviction is bounded LRU (64 entries)", async () => {
  const env = await start(genericHandler);
  for (let i = 0; i < 70; i++) {
    const r = await miruro.searchAnime("evict-" + String(i).padStart(2, "0"));
    assert.equal(r.length, 1);
  }
  assert.equal(env.calls.length, 70);
  await miruro.searchAnime("evict-00");
  assert.equal(env.calls.length, 71, "oldest entry must be evicted beyond the cap");
  await miruro.searchAnime("evict-69");
  assert.equal(env.calls.length, 71, "newest entry is still cached");
  assert.equal(miruro.getDiagnostics().last.cache_hits, 1);
});

test("cache is settings/scope aware and re-init invalidates state", async () => {
  const env = await start((call) => {
    if (call.path.startsWith("episodes/")) {
      return response({
        providers: {
          sun: { episodes: { sub: [{ id: "watch/sun/20/sub/sun-1", number: 1, title: "Ep 1" }], dub: [] } },
          bee: { episodes: { sub: [{ id: "watch/bee/20/sub/bee-1", number: 1, title: "Ep 1" }], dub: [] } }
        }
      });
    }
    return genericHandler(call);
  }, { settings: { providerOrder: "bee,sun", qualityPreference: "auto" } });

  const eps1 = await miruro.getEpisodes({ provider_anime_id: "20" });
  assert.equal(env.calls.length, 1);
  const firstSubs = JSON.parse(decodeURIComponent(eps1[0].id.split("/").pop())).sub;
  assert.deepEqual(firstSubs.map((o) => o.provider), ["bee", "sun"]);
  assert.deepEqual((await miruro.getServers(eps1[0])).map((s) => s.id), ["bee:sub", "sun:sub"]);

  await env.initialize({ providerOrder: "sun,bee", qualityPreference: "auto" });
  const eps2 = await miruro.getEpisodes({ provider_anime_id: "20" });
  assert.equal(env.calls.length, 2, "new settings/scope must not reuse old cached payload");
  const secondSubs = JSON.parse(decodeURIComponent(eps2[0].id.split("/").pop())).sub;
  assert.deepEqual(secondSubs.map((o) => o.provider), ["sun", "bee"]);
  assert.deepEqual((await miruro.getServers(eps2[0])).map((s) => s.id), ["sun:sub", "bee:sub"]);
});

test("expired stream URLs are filtered, metadata is not invented, stream payloads are never cached", async () => {
  const env = await start((call) => {
    if (call.path.startsWith("watch/")) {
      return response({
        streams: [
          { url: "https://cdn.example/expired.m3u8", type: "hls", quality: "1080p", expires_at_ms: T0 - 1 },
          { url: "https://cdn.example/future.m3u8?token=fresh", type: "hls", quality: "1080p", expires_at_ms: T0 + 60000 },
          { url: "https://cdn.example/noexp.mp4", type: "mp4", quality: "720p" },
          { url: "https://cdn.example/negative.m3u8", type: "hls", quality: "480p", expires_at_ms: -5 }
        ]
      });
    }
    return response({}, { status: 404 });
  });
  const ep = episodeFor({ sub: optsFor(["bee"]) });
  const streams = await miruro.getStreams(ep, { audio: "sub" });
  assert.equal(streams.length, 3);
  assert.ok(!streams.some((s) => s.url.includes("expired")));
  const future = streams.find((s) => s.url.includes("future"));
  assert.equal(future.url, "https://cdn.example/future.m3u8?token=fresh");
  assert.equal(future.expires_at_ms, T0 + 60000);
  assert.equal(streams.find((s) => s.url.includes("noexp")).expires_at_ms, null);
  assert.equal(streams.find((s) => s.url.includes("negative")).expires_at_ms, null);

  const streams2 = await miruro.getStreams(ep, { audio: "sub" });
  assert.equal(streams2.length, 3);
  assert.equal(env.calls.length, 2, "stream payload must be re-resolved, never replayed from cache");

  // A payload containing only expired streams must not be treated as a hit.
  const env2 = await start((call) => {
    if (call.path.startsWith("watch/") || call.path.startsWith("stream?") || call.path.startsWith("sources?")) {
      return response({ streams: [{ url: "https://cdn.example/dead.m3u8", type: "hls", expires_at_ms: T0 }] });
    }
    return response({}, { status: 404 });
  });
  assert.deepEqual(await miruro.getStreams(ep, { audio: "sub" }), []);
  assert.equal(env2.calls.length, 3, "empty mapped route falls through all routes");
  assert.equal(miruro.getDiagnostics().last.outcome, "empty");
});

test("server/provider priority: explicit server_id first, otherwise configured order", async () => {
  const env = await start((call) => {
    if (call.path.startsWith("episodes/")) {
      return response({
        providers: {
          sun: { episodes: { sub: [{ id: "watch/sun/20/sub/sun-1", number: 1, title: "Ep 1" }], dub: [] } },
          bee: { episodes: { sub: [{ id: "watch/bee/20/sub/bee-1", number: 1, title: "Ep 1" }], dub: [] } },
          alpha: { episodes: { sub: [{ id: "watch/alpha/20/sub/alpha-1", number: 1, title: "Ep 1" }], dub: [] } }
        }
      });
    }
    if (call.path.startsWith("watch/")) {
      const provider = call.path.split("/")[1];
      return response({
        streams: [{
          url: `https://cdn.example/${provider}.m3u8?q=1`,
          type: "hls",
          quality: "1080p",
          headers: { Referer: "https://ref.example/" }
        }]
      });
    }
    return response({}, { status: 404 });
  }, { settings: { providerOrder: "bee,sun", maxServers: "5" } });

  const eps = await miruro.getEpisodes({ provider_anime_id: "20" });
  assert.deepEqual((await miruro.getServers(eps[0])).map((s) => s.id), ["bee:sub", "sun:sub", "alpha:sub"]);

  const picked = await miruro.getStreams(eps[0], { audio: "Sub", server_id: "sun:sub" });
  assert.equal(picked.length, 1);
  assert.equal(picked[0].server_id, "sun:sub");
  assert.ok(env.calls[env.calls.length - 1].path.includes("watch/sun/"));
  assert.equal(miruro.getDiagnostics().last.server_attempts, 1);

  const defaultPick = await miruro.getStreams(eps[0], { audio: "Sub" });
  assert.equal(defaultPick[0].server_id, "bee:sub");
  assert.ok(env.calls[env.calls.length - 1].path.includes("watch/bee/"));
});

test("provider fallback order, empty payloads, and maxServers bound", async () => {
  const env = await start((call) => {
    const isSun = call.path.includes("provider=sun") || call.path.includes("watch/sun/") ||
      (call.path.startsWith("sources?") && call.params.get("provider") === "sun");
    if (isSun) {
      if (call.path.startsWith("watch/") || call.path.startsWith("stream?") || call.path.startsWith("sources?")) {
        return response({ streams: [] });
      }
    }
    if (call.path.startsWith("watch/bee/")) {
      return response({ streams: [{ url: "https://cdn.example/bee.m3u8", type: "hls", quality: "1080p" }] });
    }
    if (call.path.startsWith("sources?") && call.params.get("provider") === "bee") {
      return response({ streams: [] });
    }
    return response({}, { status: 404 });
  }, { settings: { providerOrder: "sun,bee" } });
  const ep = episodeFor({ sub: optsFor(["bee", "sun"]) });
  const streams = await miruro.getStreams(ep, { audio: "sub" });
  assert.equal(streams.length, 1);
  assert.equal(streams[0].server_id, "bee:sub");
  assert.equal(env.calls.length, 4, "sun tried all 3 routes before bee succeeded");
  assert.ok(env.calls[0].path.includes("sun"));
  assert.ok(env.calls[3].path.startsWith("watch/bee/"));
  const diag = miruro.getDiagnostics().last;
  assert.equal(diag.server_attempts, 2);
  assert.equal(diag.route_attempts, 4);

  const env2 = await start((call) => {
    if (call.path.startsWith("watch/sun/") || call.path.includes("provider=sun")) return response({ streams: [] });
    if (call.path.startsWith("watch/bee/")) {
      return response({ streams: [{ url: "https://cdn.example/bee.m3u8", type: "hls" }] });
    }
    return response({}, { status: 404 });
  }, { settings: { providerOrder: "sun,bee", maxServers: "1" } });
  assert.deepEqual(await miruro.getStreams(ep, { audio: "sub" }), []);
  assert.equal(env2.calls.length, 3);
  assert.equal(miruro.getDiagnostics().last.server_attempts, 1);
});

test("audio isolation: missing sub/dub never substitutes or fetches", async () => {
  const env = await start((call) => {
    if (call.path.includes("/dub/")) {
      return response({ streams: [{ url: "https://cdn.example/dub.m3u8", type: "hls", quality: "1080p" }] });
    }
    return response({}, { status: 404 });
  });
  const ep = episodeFor({
    sub: optsFor(["bee"], 20, "sub", 1),
    dub: optsFor(["bee"], 20, "dub", 1),
    hasSub: false,
    hasDub: true
  });
  assert.deepEqual(await miruro.getStreams(ep, { audio: "sub" }), []);
  assert.equal(env.calls.length, 0, "no network work when requested audio flag is false");
  assert.equal(miruro.getDiagnostics().last.outcome, "audio_unavailable");

  const english = await miruro.getStreams(ep, { audio: "English" });
  assert.equal(english.length, 1);
  assert.equal(english[0].audio, "dub");
  assert.ok(env.calls[0].path.includes("/dub/"));

  const noDub = episodeFor({ sub: optsFor(["bee"]), dub: optsFor(["bee"], 20, "dub", 1), hasSub: true, hasDub: false });
  const callsBefore = env.calls.length;
  assert.deepEqual(await miruro.getStreams(noDub, { audio: "dub" }), []);
  assert.equal(env.calls.length, callsBefore, "dub request must not fall back to sub or fetch");
});

test("native-only filtering, query preservation, header sanitization, config dedupe", async () => {
  const env = await start((call) => {
    if (call.path.startsWith("watch/")) {
      return response({
        referer: "https://global-ref.example/",
        subtitles: [],
        streams: [
          {
            url: "https://cdn.example/master.m3u8?token=abc&sig=1#frag",
            type: "hls",
            quality: "1080p",
            headers: {
              Referer: "https://keep-ref.example/",
              Cookie: "secret=1",
              Host: "bad.example",
              Range: "bytes=0-",
              "X-Custom": "yes"
            }
          },
          {
            url: "https://cdn.example/manifest.mpd?x=1",
            type: "dash",
            quality: "720p",
            referer: "https://stream-ref.example/"
          },
          { url: "https://cdn.example/video.mp4?y=2", type: "mp4", quality: "480p" },
          { url: "https://embed.example/page", type: "embed", quality: "1080p" },
          { url: "https://embed.example/fake.m3u8", type: "html", quality: "1080p" },
          { url: "http://insecure.example/x.m3u8", type: "hls", quality: "1080p" },
          {
            url: "https://cdn.example/master.m3u8?token=abc&sig=1",
            type: "hls",
            quality: "1080p",
            headers: {
              Referer: "https://keep-ref.example/",
              Cookie: "secret=1",
              Host: "bad.example",
              Range: "bytes=0-",
              "X-Custom": "yes"
            },
            subtitles: [{ url: "https://subs.example/dup.vtt", label: "Dup" }]
          },
          {
            url: "https://cdn.example/master.m3u8?token=abc&sig=1",
            type: "hls",
            quality: "720p",
            headers: { Referer: "https://keep-ref.example/" }
          }
        ]
      });
    }
    return response({}, { status: 404 });
  });
  const streams = await miruro.getStreams(episodeFor({ sub: optsFor(["bee"]) }), { audio: "sub" });
  assert.equal(streams.length, 4, "duplicate exact config merged; same URL different quality kept");
  assert.deepEqual(streams.map((s) => s.transport), ["hls", "dash", "mp4", "hls"]);
  const hls1080 = streams[0];
  assert.equal(hls1080.url, "https://cdn.example/master.m3u8?token=abc&sig=1");
  assert.equal(hls1080.quality, "1080p");
  const headerNames = hls1080.headers.map((h) => h.name.toLowerCase());
  assert.ok(!headerNames.includes("cookie"));
  assert.ok(!headerNames.includes("host"));
  assert.ok(!headerNames.includes("range"));
  assert.ok(headerNames.includes("x-custom"));
  assert.ok(hls1080.headers.some((h) => h.name === "Referer" && h.value === "https://keep-ref.example/"));
  assert.equal(hls1080.subtitles.length, 1, "duplicate config merges missing subtitles");
  assert.equal(hls1080.subtitles[0].label, "Dup");
  assert.ok(streams[1].headers.some((h) => h.name === "Referer" && h.value === "https://stream-ref.example/"));
  assert.ok(streams[2].headers.some((h) => h.name === "Referer" && h.value === "https://global-ref.example/"));
});

test("quality ordering honors settings and per-request override", async () => {
  const qualities = ["1080p", "720p", "480p", "360p", "Adaptive"];
  const handler = (call) => {
    if (call.path.startsWith("watch/")) {
      return response({
        streams: qualities.map((quality, i) => ({
          url: `https://cdn.example/q${i}.m3u8`,
          type: "hls",
          quality
        }))
      });
    }
    return response({}, { status: 404 });
  };
  const env = await start(handler);
  const ep = episodeFor({ sub: optsFor(["bee"]) });
  const pref720 = await miruro.getStreams(ep, { audio: "sub", preferred_quality: "720p" });
  assert.deepEqual(pref720.map((s) => s.quality), ["720p", "480p", "1080p", "360p", "Adaptive"]);

  await env.initialize({ qualityPreference: "1080p" });
  const pref1080 = await miruro.getStreams(ep, { audio: "sub" });
  assert.deepEqual(pref1080.map((s) => s.quality), ["1080p", "720p", "480p", "360p", "Adaptive"]);

  const pref480 = await miruro.getStreams(ep, { audio: "sub", preferred_quality: "480p" });
  assert.deepEqual(pref480.map((s) => s.quality), ["480p", "360p", "720p", "1080p", "Adaptive"]);
});

test("subtitle behavior: TTML/SSA/ASS/SRT, eng preservation, forced/default, Signs & Songs", async () => {
  const env = await start((call) => {
    if (call.path.startsWith("watch/")) {
      return response({
        streams: [{
          url: "https://cdn.example/s.m3u8",
          type: "hls",
          quality: "1080p",
          subtitles: [
            { url: "https://subs.example/en.srt", lang: "en", label: "English", type: "srt", isDefault: true },
            { url: "https://subs.example/eng.vtt", language: "eng", label: "English [CC]", format: "text/vtt" },
            { url: "https://subs.example/forced.ttml", label: "Forced", language: "English", format: "application/ttml+xml", forced: true }
          ]
        }],
        subtitles: [],
        tracks: [
          { url: "https://subs.example/en.srt", lang: "en", label: "English", type: "srt" },
          { url: "https://subs.example/signs.ssa", label: "English Signs & Songs", mimeType: "text/x-ssa" },
          { url: "https://subs.example/ja.ass", language: "Japanese", label: "Japanese", format: "captions", kind: "Subtitles" },
          { url: "https://subs.example/thumb.png", label: "Thumbs", kind: "thumbnails" },
          { url: "http://subs.example/insecure.vtt", label: "Bad" }
        ]
      });
    }
    return response({}, { status: 404 });
  });
  const streams = await miruro.getStreams(episodeFor({ sub: optsFor(["bee"]) }), { audio: "sub" });
  assert.equal(streams.length, 1);
  const subs = streams[0].subtitles;
  assert.equal(subs.length, 5);
  assert.deepEqual(subs.map((s) => s.format), ["srt", "vtt", "ttml", "ssa", "ass"]);
  assert.deepEqual(subs.map((s) => s.language), ["en", "eng", "en", "en", "ja"]);
  assert.equal(subs[0].is_default, true);
  assert.equal(subs[2].is_forced, true);
  assert.equal(subs[3].label, "English Signs & Songs");
  assert.equal(subs[4].label, "Japanese");
  assert.ok(!subs.some((s) => s.label === "Thumbs" || s.label === "Bad"));
  const viaGetter = await miruro.getSubtitles(streams[0]);
  assert.deepEqual(viaGetter, subs);
  assert.deepEqual(await miruro.getSubtitles(null), []);
});

test("legacy miruro://episode JSON ids remain compatible and format is unchanged", async () => {
  const sub = [{ provider: "bee", slug: "anikoto-1", route: "watch/bee/20/sub/anikoto-1" }];
  const legacyId = "miruro://episode/" + encodeURIComponent(JSON.stringify({
    animeId: 20, number: 1, sub, dub: []
  }));
  const legacyEp = { id: legacyId, number: 1, title: "Ep 1", thumbnail_url: null, release_info: null };
  const env = await start((call) => {
    if (call.path.startsWith("episodes/")) {
      return response({
        providers: {
          bee: { episodes: { sub: [{ id: "watch/bee/20/sub/anikoto-1", number: 1, title: "Ep 1" }], dub: [] } }
        }
      });
    }
    if (call.path.startsWith("watch/bee/20/sub/anikoto-1")) {
      return response({ streams: [{ url: "https://cdn.example/legacy.m3u8", type: "hls", quality: "1080p" }] });
    }
    return response({}, { status: 404 });
  });

  assert.deepEqual(await miruro.getServers(legacyEp), [{ id: "bee:sub", name: "bee (sub)", audio: "Sub" }]);
  const streams = await miruro.getStreams(legacyEp, { audio: "sub" });
  assert.equal(streams.length, 1);
  assert.equal(streams[0].url, "https://cdn.example/legacy.m3u8");
  assert.equal(streams[0].server_id, "bee:sub");

  const eps = await miruro.getEpisodes({ provider_anime_id: "20" });
  assert.equal(eps.length, 1);
  assert.equal(eps[0].id, legacyId, "episode id encoding must stay byte-for-byte compatible");

  const callsBefore = env.calls.length;
  assert.deepEqual(await miruro.getServers({ id: "not-miruro://x" }), []);
  assert.deepEqual(await miruro.getStreams({ id: "not-miruro://x" }, { audio: "sub" }), []);
  assert.equal(env.calls.length, callsBefore);
  assert.equal(miruro.getDiagnostics().last.outcome, "invalid_episode");
});

test("no work continues after first valid completion", async () => {
  const env = await start((call) => {
    if (call.path.startsWith("watch/bee/")) {
      return response({ streams: [{ url: "https://cdn.example/bee.m3u8", type: "hls", quality: "1080p" }] });
    }
    if (call.path.startsWith("watch/sun/")) {
      return response({ streams: [{ url: "https://cdn.example/sun.m3u8", type: "hls", quality: "1080p" }] });
    }
    if (call.path.startsWith("search?")) return response(catalogBody("search", call.params));
    return response({}, { status: 404 });
  }, { settings: { providerOrder: "bee,sun" } });
  const ep = episodeFor({ sub: optsFor(["bee", "sun"]) });
  const streams = await miruro.getStreams(ep, { audio: "sub" });
  assert.equal(streams.length, 1);
  assert.equal(streams[0].server_id, "bee:sub");
  assert.equal(env.calls.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(env.calls.length, 1, "no background route/server work after return");
  const diag = miruro.getDiagnostics().last;
  assert.equal(diag.http_requests, 1);
  assert.equal(diag.route_attempts, 1);
  assert.equal(diag.server_attempts, 1);

  await miruro.searchAnime("after-done");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(env.calls.length, 2);
});

test("initialize/dispose lifecycle, SDK check, storage hardening, stale in-flight settlement", async () => {
  const env = makeEnv(genericHandler);
  await assert.rejects(env.initialize({}, "2.0.0"), /SDK 1\.x/);

  // Corrupt persisted health is ignored safely.
  const env2 = makeEnv(genericHandler, { storageSeed: { [HEALTH_KEY]: "{not json" } });
  await env2.initialize({});
  assert.deepEqual(miruro.getDiagnostics(), { last: null, recent: [] });
  assert.equal((await miruro.searchAnime("corrupt-ok")).length, 1);

  // Out-of-range persisted values are clamped; unknown hosts are dropped.
  const seed = JSON.stringify({
    updatedAt: T0,
    hosts: {
      "https://api.hiyori.tv": {
        ewmaMs: 999999999, failures: 999, cooldownUntil: T0 + 100,
        lastSuccessAt: T0 + 999999999, lastFailureAt: T0 + 999999999, lastKind: "huge"
      },
      "https://www.neoanime.tv": {
        ewmaMs: 1, failures: 0, cooldownUntil: T0 + 999999999
      },
      "https://evil.example": { ewmaMs: 1, failures: 0, cooldownUntil: 0 }
    }
  });
  const env3 = makeEnv(genericHandler, { storageSeed: { [HEALTH_KEY]: seed } });
  await env3.initialize({});
  assert.equal((await miruro.searchAnime("hardened")).length, 1);
  assert.equal(env3.calls[0].host, HOSTS.zenos, "active persisted cooldown must be honored");
  const savedRaw = env3.storageMap.get(HEALTH_KEY);
  const saved = JSON.parse(savedRaw);
  assert.deepEqual(Object.keys(saved.hosts).sort(), [...ALL_HOSTS].map((h) => "https://" + h).sort());
  const hiyori = saved.hosts["https://api.hiyori.tv"];
  assert.ok(hiyori.ewmaMs <= 600000);
  assert.ok(hiyori.failures <= 20);
  assert.ok(hiyori.lastSuccessAt <= Date.now());
  assert.ok(hiyori.lastFailureAt <= Date.now());
  assert.ok(saved.hosts["https://www.neoanime.tv"].cooldownUntil <= T0 + 600000,
    "persisted cooldown is clamped to the provider maximum");
  assert.ok(savedRaw.length < 4096, "persisted health stays tiny/bounded");

  // dispose during an in-flight call: no stale cache/diagnostic write after.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const env4 = makeEnv(async (call) => {
    if (call.path.startsWith("search?")) {
      await gate;
      return response(catalogBody("search", call.params));
    }
    return genericHandler(call);
  });
  await env4.initialize({});
  const pending = miruro.searchAnime("during-dispose");
  for (let i = 0; i < 5 && env4.calls.length === 0; i++) await Promise.resolve();
  assert.equal(env4.calls.length, 1);
  miruro.dispose();
  release();
  assert.equal((await pending).length, 1);
  assert.deepEqual(miruro.getDiagnostics(), { last: null, recent: [] });
  await env4.initialize({});
  assert.equal((await miruro.searchAnime("during-dispose")).length, 1);
  assert.equal(env4.calls.length, 2, "nothing was written to cache after dispose");
});

test("diagnostics and logs never expose URLs, tokens or private headers", async () => {
  const env = await start((call) => {
    if (call.path.startsWith("watch/")) {
      if (call.host === HOSTS.hiyori) return response({}, { status: 503 });
      return response({
        streams: [{
          url: "https://cdn.example/private.m3u8?token=secret-token-123",
          type: "hls",
          quality: "1080p",
          headers: { Referer: "https://private-ref.example/", Cookie: "session=secret-cookie" }
        }]
      });
    }
    return response({}, { status: 404 });
  });
  const streams = await miruro.getStreams(episodeFor({ sub: optsFor(["bee"]) }), {
    audio: "sub",
    server_id: "bee:sub"
  });
  assert.equal(streams.length, 1);
  assert.ok(env.logs.length >= 1, "multi-request/failure operation emits compact diagnostics");
  const allLogs = env.logs.join("\n");
  const diagJson = JSON.stringify(miruro.getDiagnostics());
  for (const surface of [allLogs, diagJson]) {
    assert.ok(!surface.includes("http://"));
    assert.ok(!surface.includes("https://"));
    assert.ok(!surface.includes("secret-token"));
    assert.ok(!surface.includes("secret-cookie"));
    assert.ok(!surface.includes("Cookie"));
    assert.ok(!surface.includes("Authorization"));
    assert.ok(!surface.includes("api.hiyori"));
    assert.ok(!surface.includes("cdn.example"));
    assert.ok(!surface.includes("private-ref"));
  }
  const allowed = new Set([
    "operation", "duration_ms", "http_requests", "mirror_attempts", "route_attempts",
    "server_attempts", "cache_hits", "cache_misses", "coalesced_requests",
    "host_cache_hits", "timeout", "outcome"
  ]);
  for (const diag of miruro.getDiagnostics().recent) {
    for (const key of Object.keys(diag)) assert.ok(allowed.has(key), "unexpected diagnostics field " + key);
  }
});
