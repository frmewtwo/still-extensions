#!/usr/bin/env node
// Deterministic before/after benchmark for Miruro.
// Compares the frozen v1.0.2 provider against providers/miruro.js under the
// same mock STILL bridge and simulated clock (no wall-clock/network jitter).
//
// Usage: node tests/benchmarks/miruro.bench.mjs [--json]
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const START_CLOCK = 1_800_000_000_000;
const HOSTS = {
  hiyori: "api.hiyori.tv",
  zenos: "miruro.zenos.my.id",
  neo: "www.neoanime.tv"
};

async function loadProviders() {
  const baseline = (await import(pathToFileURL(join(HERE, "miruro-v1.0.2.js")).href + "?bench=baseline")).default;
  const optimized = (await import(pathToFileURL(join(ROOT, "providers", "miruro.js")).href + "?bench=optimized")).default;
  return { baseline, optimized };
}

function makeResponse(body, status = 200) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    url: "",
    headers: { get: () => null },
    text: async () => text,
    json: async () => JSON.parse(text)
  };
}

function benchEpisode(providers) {
  const sub = providers.map((provider) => ({
    provider,
    slug: `${provider}-1`,
    route: `watch/${provider}/5000/sub/${provider}-1`
  }));
  return {
    id: "miruro://episode/" + encodeURIComponent(JSON.stringify({ animeId: 5000, number: 1, sub, dub: [] })),
    number: 1,
    title: "Episode 1",
    thumbnail_url: null,
    has_sub: true,
    has_dub: false,
    release_info: null
  };
}

function catalogResponder(latencyFor, statusFor) {
  return (call, iteration) => {
    const id = 5000 + iteration;
    const title = `Bench Title ${iteration}`;
    const latencyMs = latencyFor(call.host);
    const status = statusFor ? statusFor(call.host) : 200;
    if (status !== 200) return { latencyMs, status, body: {} };
    if (call.path.startsWith("search?")) {
      return {
        latencyMs,
        status: 200,
        body: { results: [{ id, title: { english: title, romaji: title }, format: "TV", seasonYear: 2024 }] }
      };
    }
    if (call.path.startsWith("info/")) {
      return { latencyMs, status: 200, body: { id, title: { english: title }, format: "TV", seasonYear: 2024 } };
    }
    if (call.path.startsWith("episodes/")) {
      return {
        latencyMs,
        status: 200,
        body: {
          providers: {
            bee: { episodes: { sub: [{ id: `watch/bee/${id}/sub/ep-1`, number: 1, title: "Episode 1" }], dub: [] } },
            sun: { episodes: { sub: [{ id: `watch/sun/${id}/sub/ep-1`, number: 1, title: "Episode 1" }], dub: [] } }
          }
        }
      };
    }
    if (call.path.startsWith("watch/")) {
      return {
        latencyMs,
        status: 200,
        body: {
          streams: [{
            url: `https://cdn.example/${id}/master.m3u8?token=bench&sig=1`,
            type: "hls",
            quality: "1080p",
            headers: { Referer: "https://ref.example/" }
          }],
          subtitles: [{ url: `https://subs.example/${id}.vtt`, label: "English", language: "en" }]
        }
      };
    }
    return { latencyMs, status: 404, body: {} };
  };
}

async function catalogWorkflow(provider, iteration) {
  const id = 5000 + iteration;
  const title = `Bench Title ${iteration}`;
  const search = await provider.searchAnime(title);
  const resolved = await provider.resolveAnime({
    anilist_id: id,
    title,
    season: 1,
    format: "TV",
    release_year: 2024,
    title_hints: []
  });
  const episodes = await provider.getEpisodes({ provider_anime_id: String(id) });
  const streams = await provider.getStreams(episodes[0], { audio: "sub" });
  return Boolean(
    search.length > 0 &&
    resolved && resolved.anilist_id === id &&
    episodes.length > 0 &&
    streams.length > 0 &&
    streams[0].transport === "hls"
  );
}

const scenarios = [
  {
    name: "healthy",
    iterations: 12,
    respond: catalogResponder(() => 25),
    run: catalogWorkflow,
    success: (ok) => ok === true
  },
  {
    name: "slow-primary",
    iterations: 20,
    respond: catalogResponder((host) => (host === HOSTS.hiyori ? 4000 : 25)),
    run: catalogWorkflow,
    success: (ok) => ok === true
  },
  {
    name: "primary-down-fallback",
    iterations: 20,
    respond: catalogResponder(() => 30, (host) => (host === HOSTS.hiyori ? 503 : 200)),
    run: catalogWorkflow,
    success: (ok) => ok === true
  },
  {
    name: "all-routes-fail",
    iterations: 5,
    respond: () => ({ latencyMs: 10, status: 404, body: {} }),
    run: async (provider) => {
      const ep = benchEpisode(["bee", "bonk", "hop", "kiwi", "pewe"]);
      const streams = await provider.getStreams(ep, { audio: "sub" });
      return Array.isArray(streams) && streams.length === 0;
    },
    success: (empty, durationMs) => empty === true && durationMs <= 12000
  },
  {
    name: "all-mirrors-hang",
    iterations: 5,
    gapMs: 60000,
    respond: () => ({ hang: true }),
    run: async (provider) => {
      const ep = benchEpisode(["bee", "bonk", "hop", "kiwi", "pewe"]);
      const streams = await provider.getStreams(ep, { audio: "sub" });
      return Array.isArray(streams) && streams.length === 0;
    },
    success: (empty, durationMs) => empty === true && durationMs <= 12000
  },
  {
    name: "concurrent-duplicate-search",
    iterations: 8,
    respond: (call, iteration) => ({ latencyMs: 40, status: 200, body: catalogResponder(() => 0)(call, iteration).body }),
    run: async (provider, iteration) => {
      const query = `Concurrent Title ${iteration}`;
      return Promise.all([provider.searchAnime(query), provider.searchAnime(query)]);
    },
    success: (results) => Array.isArray(results) && results.every((r) => Array.isArray(r) && r.length > 0)
  }
];

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function summarize(durations, successCount, requestCount, peakConcurrency, iterations) {
  const sorted = durations.slice().sort((a, b) => a - b);
  const mean = durations.reduce((a, b) => a + b, 0) / Math.max(1, durations.length);
  return {
    requests_total: requestCount,
    requests_per_iteration: requestCount / iterations,
    median_ms: percentile(sorted, 0.5),
    p95_ms: percentile(sorted, 0.95),
    min_ms: sorted[0] || 0,
    max_ms: sorted[sorted.length - 1] || 0,
    mean_ms: Math.round(mean * 100) / 100,
    success_rate: successCount / iterations,
    peak_concurrency: peakConcurrency
  };
}

async function runScenario(provider, scenario) {
  let clock = START_CLOCK;
  let active = 0;
  let peak = 0;
  let requests = 0;
  let currentIteration = 0;
  const storage = new Map();

  const realDateNow = Date.now;
  Date.now = () => clock;
  const realWarn = console.warn;
  console.warn = () => {};

  globalThis.__still = {
    sdkVersion: "1.0.0",
    fetch: (url, init = {}) => {
      const u = new URL(String(url));
      const call = {
        host: u.host,
        path: u.pathname.replace(/^\//, "") + u.search,
        params: u.searchParams,
        timeoutMs: Number(init && init.timeoutMs) || 0
      };
      requests++;
      active++;
      if (active > peak) peak = active;
      const startedAt = clock;
      const spec = scenario.respond(call, currentIteration);
      return new Promise((resolve, reject) => {
        queueMicrotask(() => {
          const latency = spec.hang ? call.timeoutMs : Number(spec.latencyMs) || 0;
          clock = Math.max(clock, startedAt + latency);
          active--;
          if (spec.hang) {
            const err = new Error("Network timeout");
            err.code = "NetworkTimeout";
            reject(err);
          } else {
            resolve(makeResponse(spec.body, spec.status == null ? 200 : spec.status));
          }
        });
      });
    },
    crypto: { sha256: () => "0".repeat(64), base64Encode: (s) => s, base64Decode: (s) => s },
    storage: {
      get: (key) => (storage.has(String(key)) ? storage.get(String(key)) : null),
      set: (key, value) => { storage.set(String(key), String(value)); return true; },
      remove: (key) => { storage.delete(String(key)); return true; }
    },
    settings: {}
  };

  try {
    provider.dispose();
    await provider.initialize({
      sdkVersion: "1.0.0",
      extensionId: "still.miruro",
      extensionVersion: "0.0.0-bench",
      settings: {}
    });
    const durations = [];
    let successes = 0;
    for (let i = 0; i < scenario.iterations; i++) {
      currentIteration = i;
      const startedAt = clock;
      const value = await scenario.run(provider, i);
      const duration = clock - startedAt;
      durations.push(duration);
      if (scenario.success(value, duration)) successes++;
      if (scenario.gapMs) clock += scenario.gapMs;
    }
    provider.dispose();
    return summarize(durations, successes, requests, peak, scenario.iterations);
  } finally {
    Date.now = realDateNow;
    console.warn = realWarn;
  }
}

function assertRegressions(rows) {
  const failures = [];
  for (const row of rows) {
    const b = row.baseline;
    const o = row.optimized;
    if (o.requests_per_iteration > b.requests_per_iteration)
      failures.push(`${row.name}: optimized requests/iter ${o.requests_per_iteration} > baseline ${b.requests_per_iteration}`);
    if (o.median_ms > b.median_ms)
      failures.push(`${row.name}: optimized median ${o.median_ms} > baseline ${b.median_ms}`);
    if (o.p95_ms > b.p95_ms)
      failures.push(`${row.name}: optimized p95 ${o.p95_ms} > baseline ${b.p95_ms}`);
    if (o.peak_concurrency > b.peak_concurrency)
      failures.push(`${row.name}: optimized peak concurrency ${o.peak_concurrency} > baseline ${b.peak_concurrency}`);
    if (o.success_rate < b.success_rate)
      failures.push(`${row.name}: optimized success ${o.success_rate} < baseline ${b.success_rate}`);
  }
  return failures;
}

export async function runBenchmarks() {
  const { baseline, optimized } = await loadProviders();
  const rows = [];
  for (const scenario of scenarios) {
    const before = await runScenario(baseline, scenario);
    const after = await runScenario(optimized, scenario);
    rows.push({ name: scenario.name, iterations: scenario.iterations, baseline: before, optimized: after });
  }
  return rows;
}

function markdown(rows) {
  const lines = [];
  lines.push("| Scenario | Iter | Provider | Requests/iter | Total req | Median ms | p95 ms | Success | Peak conc. |");
  lines.push("|---|---:|---|---:|---:|---:|---:|---:|---:|");
  for (const row of rows) {
    for (const [label, r] of [["v1.0.2", row.baseline], ["v1.0.3", row.optimized]]) {
      lines.push(
        `| ${row.name} | ${row.iterations} | ${label} | ${r.requests_per_iteration} | ${r.requests_total} | ` +
        `${r.median_ms} | ${r.p95_ms} | ${(r.success_rate * 100).toFixed(0)}% | ${r.peak_concurrency} |`
      );
    }
  }
  return lines.join("\n");
}

async function main() {
  const rows = await runBenchmarks();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ generated_by: "tests/benchmarks/miruro.bench.mjs", scenarios: rows }, null, 2));
  } else {
    console.log(markdown(rows));
  }
  const failures = assertRegressions(rows);
  if (failures.length) {
    console.error("\nBenchmark regression(s):");
    for (const f of failures) console.error(" - " + f);
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
