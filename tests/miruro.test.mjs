// Fixture tests for Miruro against a mock STILL bridge (__still.fetch
// returning the exact STILL response shape: {status, text(), headers.get}).
// Payload shapes mirror the live API (api.hiyori.tv) captured 2026-12-27.
import { test } from "node:test";
import assert from "node:assert/strict";

const EPISODES = {
  providers: {
    bee: {
      episodes: {
        sub: [{ id: "watch/bee/20/sub/anikoto-1", number: 1, title: "Enter: Naruto Uzumaki!", image: "https://img.example/ep1.jpg", airDate: "2002-10-03" },
              { id: "watch/bee/20/sub/anikoto-2", number: 2, title: "My Name is Konohamaru!" },
              { id: "watch/bee/20/sub/shadow-1", number: 3, title: "Shadow ep" },
              { id: "watch/bee/20/sub/array-1", number: 4, title: "Array ep" }],
        dub: [{ id: "watch/bee/20/dub/anikoto-1", number: 1, title: "Enter: Naruto Uzumaki!" }]
      }
    },
    sun: {
      episodes: {
        sub: [{ id: "watch/sun/20/sub/icarus-1", number: 1, title: "Enter: Naruto Uzumaki!" }],
        dub: []
      }
    }
  }
};
const WATCH_SUB = {
  streams: [
    { url: "https://fetch1.nexabloom.top/anime/x/master.m3u8", quality: "Auto", type: "hls", headers: { Referer: "https://megaplay.buzz/", Cookie: "secret=1" } },
    { url: "https://megaplay.buzz/stream/s-2/12352/sub", type: "embed" },
    { url: "https://cdn.example/ep1.mp4", quality: "720p", type: "mp4" }
  ],
  subtitles: [
    { url: "https://subs.example/eng.vtt", label: "English", language: "en", isDefault: true },
    { url: "http://insecure.example/x.vtt", label: "Bad" }
  ]
};

function fixtureFetch(url) {
  const u = String(url);
  const body = (obj) => JSON.stringify(obj);
  let payload = null;
  if (u.includes("/search?query=Naruto")) payload = { results: [{ id: 20, title: { english: "Naruto", romaji: "NARUTO" }, format: "TV", seasonYear: 2002, season: "FALL" }, { id: 10075, title: { english: "NARUTO×UT" }, seasonYear: 2011 }] };
  else if (u.includes("/info/20")) payload = { id: 20, title: { english: "Naruto" }, format: "TV", seasonYear: 2002 };
  else if (u.includes("/info/99999")) payload = null, payload = { id: 20, title: { english: "Naruto" } }; // mirror lying about id
  else if (u.includes("/episodes/20")) payload = EPISODES;
  else if (u.includes("/watch/bee/20/sub/shadow-1")) payload = {
    streams: [{ url: "https://cdn.example/shadow.m3u8", type: "hls" }],
    subtitles: [],
    tracks: [{ url: "https://subs.example/ja.ass", label: "Japanese", language: "Japanese", kind: "Subtitles", format: "captions" }]
  };
  else if (u.includes("/watch/bee/20/sub/array-1")) payload = {
    results: [{ url: "https://cdn.example/array.m3u8", type: "hls" }],
    subtitles: [{ file: "https://subs.example/en.vtt?tok=1", label: "English (CC)", language: "English (CC)", kind: "SUBTITLES" }],
    tracks: []
  };
  else if (u.includes("/watch/bee/20/sub/")) payload = WATCH_SUB;
  else if (u.includes("/watch/bee/20/dub/")) payload = { streams: [{ url: "https://cdn.example/dub.m3u8", type: "hls" }] };
  else if (u.includes("://evil.example/")) throw new Error("undeclared host fetched: " + u);
  const text = payload === null ? "{}" : body(payload);
  return Promise.resolve({
    ok: true, status: payload === null ? 404 : 200, url: u,
    headers: { get: () => null, raw: () => ({}) },
    text: async () => text,
    json: async () => JSON.parse(text)
  });
}

globalThis.__still = {
  sdkVersion: "1.0.0",
  fetch: (url) => fixtureFetch(url),
  crypto: { sha256: () => "0".repeat(64), base64Encode: (s) => s, base64Decode: (s) => s },
  storage: { get: () => null, set: () => true, remove: () => {} },
  settings: {}
};

const { default: miruro } = await import("../providers/miruro.js");

test("initialize + searchAnime returns AniList-id matches", async () => {
  await miruro.initialize({ sdkVersion: "1.0.0", extensionId: "still.miruro", extensionVersion: "1.0.0", settings: {} });
  const res = await miruro.searchAnime("Naruto");
  assert.equal(res.length, 2);
  assert.equal(res[0].provider_id, "still.miruro");
  assert.equal(res[0].anilist_id, 20);
  assert.equal(res[0].provider_anime_id, "20");
  assert.equal(res[0].release_year, 2002);
});

test("resolveAnime exact AniList id wins and carries season through", async () => {
  const m = await miruro.resolveAnime({ anilist_id: 20, title: "Naruto", season: 1, format: "TV", release_year: 2002, title_hints: [] });
  assert.ok(m);
  assert.equal(m.anilist_id, 20);
  assert.equal(m.provider_anime_id, "20");
  assert.equal(m.season, 1);
});

test("resolveAnime returns null when mirror reports a different id", async () => {
  const m = await miruro.resolveAnime({ anilist_id: 99999, title: "Naruto", season: 1, title_hints: [] });
  assert.equal(m, null);
});

test("getEpisodes merges sub/dub per number (one STILL episode)", async () => {
  const eps = await miruro.getEpisodes({ provider_anime_id: "20" });
  assert.equal(eps.length, 4);
  assert.equal(eps[0].number, 1);
  assert.equal(eps[0].has_sub, true);
  assert.equal(eps[0].has_dub, true);
  assert.equal(eps[1].has_dub, false);
  assert.equal(eps[0].thumbnail_url, "https://img.example/ep1.jpg");
  const servers = await miruro.getServers(eps[0]);
  assert.ok(servers.some((s) => s.audio === "Sub"));
  assert.ok(servers.some((s) => s.audio === "Dub"));
});

test("getStreams filters embeds, strips Cookie header, attaches subtitles", async () => {
  const eps = await miruro.getEpisodes({ provider_anime_id: "20" });
  const streams = await miruro.getStreams(eps[0], { audio: "Sub" });
  assert.ok(streams.length >= 2);
  assert.ok(streams.every((s) => ["hls", "dash", "mp4"].includes(s.transport)));
  assert.ok(streams.every((s) => s.audio === "sub"));
  assert.ok(!streams.some((s) => s.url.includes("/stream/s-2/")), "embed entry leaked");
  const hls = streams.find((s) => s.transport === "hls");
  assert.ok(!hls.headers.some((h) => h.name.toLowerCase() === "cookie"), "Cookie header must be dropped");
  assert.ok(hls.headers.some((h) => h.name === "Referer"));
  assert.equal(hls.subtitles.length, 1, "http subtitle must be dropped");
  assert.equal(hls.subtitles[0].label, "English");
  assert.equal(hls.subtitles[0].is_default, true);
  assert.equal(hls.subtitles[0].language, "en");
  assert.equal(hls.subtitles[0].format, "vtt");
});

test("subtitles regression: empty subtitles must not shadow tracks; kind case; display-name language", async () => {
  const eps = await miruro.getEpisodes({ provider_anime_id: "20" });
  const ep3 = eps.find((e) => e.number === 3);
  const streams = await miruro.getStreams(ep3, { audio: "Sub" });
  assert.ok(streams.length >= 1, "shadow stream missing");
  assert.equal(streams[0].subtitles.length, 1, "tracks dropped behind subtitles: []: " + JSON.stringify(streams[0].subtitles));
  assert.equal(streams[0].subtitles[0].language, "ja", "rawLang 'Japanese' must normalize to ja");
  assert.equal(streams[0].subtitles[0].format, "ass", "generic format 'captions' must fall back to .ass URL");
});

test("subtitles regression: array payload.results keeps top-level payload.subtitles", async () => {
  const eps = await miruro.getEpisodes({ provider_anime_id: "20" });
  const ep4 = eps.find((e) => e.number === 4);
  const streams = await miruro.getStreams(ep4, { audio: "Sub" });
  assert.ok(streams.length >= 1, "array-results stream missing: " + JSON.stringify(streams));
  assert.equal(streams[0].subtitles.length, 1, "top-level subtitles dropped: " + JSON.stringify(streams[0].subtitles));
  assert.equal(streams[0].subtitles[0].language, "en", "'English (CC)' must normalize to en");
  assert.equal(streams[0].subtitles[0].format, "vtt");
});

test("getStreams dub preference never returns sub streams", async () => {
  const eps = await miruro.getEpisodes({ provider_anime_id: "20" });
  const streams = await miruro.getStreams(eps[0], { audio: "Dub" });
  assert.ok(streams.length >= 1);
  assert.ok(streams.every((s) => s.audio === "dub"));
  // Episode 2 has no dub: must return [] rather than substitute sub.
  const ep2 = await miruro.getStreams(eps[1], { audio: "Dub" });
  assert.deepEqual(ep2, []);
});

test("settings descriptors exist and manifest settings match keys", async () => {
  const { SHIPPED } = await import("../scripts/extensions.mjs");
  const manifest = SHIPPED.find((e) => e.id === "still.miruro");
  const keys = miruro.getSettings().map((s) => s.key).sort();
  assert.deepEqual(keys, manifest.settings.map((s) => s.key).sort());
});

test("getStreams merges stream-specific subtitles and preserves format and language roles", async () => {
  const prevFetch = globalThis.__still.fetch;
  globalThis.__still.fetch = async (url) => {
    if (String(url).includes("/watch/")) {
      return {
        ok: true, status: 200, url,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({
          streams: [{
            url: "https://cdn.example/with-subs.m3u8",
            type: "hls",
            quality: "1080p",
            subtitles: [
              { url: "https://cdn.example/sub/en-cc", language: "eng", label: "English [CC]", format: "text/vtt", isDefault: false },
              { url: "https://cdn.example/sub/typeset", label: "English Signs & Songs", mimeType: "text/x-ssa" }
            ]
          }],
          subtitles: [
            { url: "https://cdn.example/sub/en-std.srt", lang: "en", label: "English", type: "srt", isDefault: true }
          ]
        }),
        json: async () => ({
          streams: [{
            url: "https://cdn.example/with-subs.m3u8",
            type: "hls",
            quality: "1080p",
            subtitles: [
              { url: "https://cdn.example/sub/en-cc", language: "eng", label: "English [CC]", format: "text/vtt", isDefault: false },
              { url: "https://cdn.example/sub/typeset", label: "English Signs & Songs", mimeType: "text/x-ssa" }
            ]
          }],
          subtitles: [
            { url: "https://cdn.example/sub/en-std.srt", lang: "en", label: "English", type: "srt", isDefault: true }
          ]
        })
      };
    }
    return prevFetch(url);
  };
  try {
    const eps = await miruro.getEpisodes({ provider_anime_id: "20" });
    const streams = await miruro.getStreams(eps[0], { audio: "Sub" });
    const target = streams.find((s) => s.url === "https://cdn.example/with-subs.m3u8");
    assert.ok(target, "expected stream with merged subtitles");
    assert.equal(target.subtitles.length, 3);
    assert.equal(target.subtitles[0].format, "vtt");
    assert.equal(target.subtitles[0].language, "eng");
    assert.equal(target.subtitles[0].label, "English [CC]");
    assert.equal(target.subtitles[1].format, "ssa");
    assert.equal(target.subtitles[1].language, "en");
    assert.equal(target.subtitles[1].label, "English Signs & Songs");
    assert.equal(target.subtitles[2].format, "srt");
    assert.equal(target.subtitles[2].language, "en");
    assert.equal(target.subtitles[2].label, "English");
    assert.equal(target.subtitles[2].is_default, true);
  } finally {
    globalThis.__still.fetch = prevFetch;
  }
});

test("resolveAnime propagates transient errors and only returns null on verified 404 across all mirrors", async () => {
  const prevFetch = globalThis.__still.fetch;
  const seenTimeouts = [];
  try {
    // All mirrors return 503 -> must throw (never return null for negative caching).
    globalThis.__still.fetch = async (url, opts) => {
      seenTimeouts.push(opts && opts.timeoutMs);
      return {
        ok: false, status: 503, url,
        headers: { get: () => null, raw: () => ({}) },
        text: async () => "",
        json: async () => ({})
      };
    };
    await assert.rejects(
      () => miruro.resolveAnime({ anilist_id: 77701, title: "Test", season: 1, title_hints: [] }),
      (err) => err && err.status === 503 && err.code === "ProviderUnavailable"
    );
    assert.ok(seenTimeouts.length === 3, "expected all 3 mirrors tried on 503");
    assert.ok(seenTimeouts.every((t) => t > 0 && t <= 4000), "per-mirror timeout must be <= 4000ms: " + JSON.stringify(seenTimeouts));

    // Mirror 1 returns 404, mirror 2 times out -> must throw NetworkTimeout, NOT null.
    let call = 0;
    globalThis.__still.fetch = async (url) => {
      call++;
      if (call === 1) {
        return {
          ok: false, status: 404, url,
          headers: { get: () => null, raw: () => ({}) },
          text: async () => "{}",
          json: async () => ({})
        };
      }
      const err = new Error("HTTP request timed out");
      err.code = "NetworkTimeout";
      throw err;
    };
    await assert.rejects(
      () => miruro.resolveAnime({ anilist_id: 77702, title: "Test", season: 1, title_hints: [] }),
      (err) => err && err.code === "NetworkTimeout"
    );

    // All mirrors return 404 -> verified absence returns null.
    let notFoundCalls = 0;
    globalThis.__still.fetch = async (url) => {
      notFoundCalls++;
      return {
        ok: false, status: 404, url,
        headers: { get: () => null, raw: () => ({}) },
        text: async () => "{}",
        json: async () => ({})
      };
    };
    const absent = await miruro.resolveAnime({ anilist_id: 77703, title: "Absent", season: 1, title_hints: [] });
    assert.equal(absent, null);
    assert.equal(notFoundCalls, 3);
  } finally {
    globalThis.__still.fetch = prevFetch;
  }
});
