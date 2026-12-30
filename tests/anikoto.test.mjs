// Fixture tests for AniKoto against a mock STILL bridge. HTML/JSON shapes
// mirror mewtwo-repo tests/anikoto.test.js (upstream MIT fixtures), plus a
// real MegaPlay AES-256-CBC `enc` blob generated here with Node crypto
// using the player's public TRUST_AES key/IV (zero-padded key, as upstream).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";

function megaEnc(plaintext) {
  const key = Buffer.alloc(32);
  Buffer.from("i?LMTAx0Q6,:}50U", "utf8").copy(key);
  const iv = Buffer.from("W0;27ToaUpl_P%'c", "utf8");
  const c = createCipheriv("aes-256-cbc", key, iv);
  const enc = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return enc.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const ENC = megaEnc(JSON.stringify({
  file: "https://cdn.example/enc-master.m3u8",
  tracks: [{ file: "https://subs.example/ja.srt", label: "Japanese", kind: "CAPTIONS", language: "Japanese" }]
}));
const calls = [];

function fixtureFetch(url, opts) {
  const u = String(url);
  calls.push(u);
  const json = (o) => JSON.stringify(o);
  const routes = [
    ["anikototv.bz/filter?keyword=Frieren", `<div class="item"><a href="/watch/frieren"><div class="name d-title">Frieren: Beyond Journey's End</div></a></div><div class="item"><a href="/watch/frieren-season-2"><div class="name d-title">Frieren: Beyond Journey's End Season 2</div></a></div>`],
    ["anikototv.bz/watch/frieren", `<h1 class="title d-title">Frieren: Beyond Journey's End</h1><div data-id="42"></div><meta property="og:image" content="https://img.example/f.jpg"><span>2023</span>`],
    ['anikototv.bz/ajax/episode/list/42', json({ ok: true, result: '<a data-id="501" data-ids="srv-sub-dub" data-num="1" data-sub="1" data-dub="1" data-mal="52991" data-slug="1" data-timestamp="1700000000" title="Episode 1">Episode 1</a><a data-id="502" data-ids="srv-sub-only" data-num="2" data-sub="1" data-dub="0" title="Episode 2">Episode 2</a>' })],
    ["ajax/server/list?servers=srv-sub-dub", json({ ok: true, result: '<div data-type="sub"><li data-link-id="100">VidPlay</li></div><div data-type="dub"><li data-link-id="101">VidPlay</li></div><div data-type="sub"><li data-link-id="102">HD</li></div>' })],
    ["ajax/server/list?servers=srv-sub-only", json({ ok: true, result: '<div data-type="sub"><li data-link-id="100">VidPlay</li></div>' })],
    ["ajax/server?get=100", json({ ok: true, result: { url: "https://vidtube.site/stream/mal/52991/1/sub" } })],
    ["ajax/server?get=101", json({ ok: true, result: { url: "https://vidtube.site/stream/mal/52991/1/dub" } })],
    ["ajax/server?get=102", json({ ok: true, result: { url: "https://megaplay.buzz/stream/mal/52991/1/sub" } })],
    ["vidtube.site/stream/mal/52991/1/sub", '<div data-id="9001"></div>'],
    ["vidtube.site/stream/mal/52991/1/dub", '<div data-id="9001"></div>'],
    ["vidtube.site/stream/getSources?id=9001&type=sub", json({ sources: { file: "https://cdn.example/frieren-sub.m3u8" }, tracks: [{ file: "https://subs.example/en.vtt?x=1", label: "English", kind: "Captions", default: true, language: "English (CC)" }, { url: "https://subs.example/es.ass", label: "Spanish", kind: "subtitles" }] })],
    ["vidtube.site/stream/getSources?id=9001&type=dub", json({ sources: { file: "https://cdn.example/frieren-dub.m3u8" }, tracks: [] })],
    ["megaplay.buzz/stream/mal/52991/1/sub", '<div data-id="9002"></div>'],
    ["megaplay.buzz/stream/getSourcesNew?id=9002&type=sub", json({ enc: ENC, tracks: [] })]
  ];
  for (const [needle, body] of routes) {
    if (u.includes(needle)) {
      return Promise.resolve({
        ok: true, status: 200, url: u,
        headers: { get: () => null, raw: () => ({}) },
        text: async () => body,
        json: async () => JSON.parse(body)
      });
    }
  }
  return Promise.resolve({
    ok: false, status: 404, url: u,
    headers: { get: () => null, raw: () => ({}) },
    text: async () => "{}",
    json: async () => ({})
  });
}

globalThis.__still = {
  sdkVersion: "1.0.0",
  fetch: (url, opts) => fixtureFetch(url, opts),
  crypto: { sha256: () => "0".repeat(64), base64Encode: (s) => s, base64Decode: (s) => s },
  storage: { get: () => null, set: () => true, remove: () => {} },
  settings: {}
};

const { default: anikoto } = await import("../providers/anikoto.js");

test("initialize + searchAnime", async () => {
  await anikoto.initialize({ sdkVersion: "1.0.0", extensionId: "still.anikoto", extensionVersion: "1.0.0", settings: {} });
  const res = await anikoto.searchAnime("Frieren");
  assert.equal(res.length, 2);
  assert.equal(res[0].anilist_id, null, "AniList id must never be fabricated");
  assert.equal(res[0].provider_anime_id, "frieren");
});

test("resolveAnime season discipline", async () => {
  const s1 = await anikoto.resolveAnime({ anilist_id: 154587, title: "Frieren: Beyond Journey's End", title_hints: ["Sousou no Frieren"], season: 1, format: "TV", release_year: 2023 });
  assert.ok(s1, "season 1 must resolve");
  assert.equal(s1.provider_anime_id, "frieren");
  assert.equal(s1.anilist_id, null);
  const s2 = await anikoto.resolveAnime({ anilist_id: 999, title: "Frieren: Beyond Journey's End", title_hints: [], season: 2, format: "TV", release_year: 2023 });
  // Season-2 fixture exists as an exact-title card only under its full
  // "… Season 2" title; asking for the S1 title as season 2 must not
  // silently return the S1 entry labeled as a season-2 match.
  if (s2) assert.equal(s2.provider_anime_id, "frieren-season-2");
});

test("getEpisodes carries sub/dub flags and opaque server token", async () => {
  const eps = await anikoto.getEpisodes({ provider_anime_id: "frieren" });
  assert.equal(eps.length, 2);
  assert.equal(eps[0].has_sub, true);
  assert.equal(eps[0].has_dub, true);
  assert.equal(eps[1].has_dub, false);
  assert.ok(eps[0].id.startsWith("anikoto://sub/srv-sub-dub/11/1/"));
});

test("getServers lists sub/dub servers", async () => {
  const eps = await anikoto.getEpisodes({ provider_anime_id: "frieren" });
  const servers = await anikoto.getServers(eps[0]);
  assert.ok(servers.some((s) => s.audio === "Sub"));
  assert.ok(servers.some((s) => s.audio === "Dub"));
});

test("getStreams sub: plain vidtube + AES-decrypted megaplay, native only", async () => {
  const eps = await anikoto.getEpisodes({ provider_anime_id: "frieren" });
  const streams = await anikoto.getStreams(eps[0], { audio: "Sub" });
  const urls = streams.map((s) => s.url);
  assert.ok(urls.includes("https://cdn.example/frieren-sub.m3u8"), JSON.stringify(urls));
  assert.ok(urls.includes("https://cdn.example/enc-master.m3u8"), "AES enc blob must decrypt to the master m3u8: " + JSON.stringify(urls));
  assert.ok(streams.every((s) => s.transport === "hls" && s.audio === "sub"));
  assert.ok(streams.every((s) => !s.url.includes("#anikoto-")), "fragment tagging must not leak");
  const sub = streams.find((s) => s.subtitles.length);
  assert.ok(sub && sub.subtitles[0].label === "English" && sub.subtitles[0].language === "en" && sub.subtitles[0].is_default === true);
  assert.ok(streams[0].headers.some((h) => h.name === "Referer"));
});

test("subtitles regression: kind case, display-name language, URL format fallback, decrypted tracks", async () => {
  const eps = await anikoto.getEpisodes({ provider_anime_id: "frieren" });
  const streams = await anikoto.getStreams(eps[0], { audio: "Sub" });
  const plain = streams.find((s) => s.url.includes("frieren-sub.m3u8"));
  assert.ok(plain, "plain stream missing: " + JSON.stringify(streams.map((s) => s.url)));
  const en = plain.subtitles.find((s) => s.label === "English");
  assert.ok(en, "uppercase kind Captions track dropped: " + JSON.stringify(plain.subtitles));
  assert.equal(en.language, "en", "rawLang 'English (CC)' must normalize to en");
  assert.equal(en.format, "vtt", ".vtt URL fallback (before ?)");
  const es = plain.subtitles.find((s) => s.label === "Spanish");
  assert.ok(es, "t.url track dropped: " + JSON.stringify(plain.subtitles));
  assert.equal(es.language, "es");
  assert.equal(es.format, "ass", ".ass URL fallback when format missing");
  const encStream = streams.find((s) => s.url.includes("enc-master.m3u8"));
  assert.ok(encStream, "encrypted stream missing");
  assert.equal(encStream.subtitles.length, 1, "decrypted j.enc tracks must be kept despite outer tracks: []");
  assert.equal(encStream.subtitles[0].language, "ja");
  assert.equal(encStream.subtitles[0].format, "srt");
});

test("getStreams dub: only dub cut, audio never substituted", async () => {
  const eps = await anikoto.getEpisodes({ provider_anime_id: "frieren" });
  const streams = await anikoto.getStreams(eps[0], { audio: "Dub" });
  assert.ok(streams.length >= 1);
  assert.ok(streams.every((s) => s.audio === "dub"));
  assert.ok(streams.some((s) => s.url.includes("frieren-dub.m3u8")));
  const ep2dub = await anikoto.getStreams(eps[1], { audio: "Dub" });
  assert.deepEqual(ep2dub, []);
});

test("resolveAnime propagates transient errors and does not poison detailCache or serverListCache", async () => {
  const prevFetch = globalThis.__still.fetch;
  const seenTimeouts = [];
  try {
    // Transient timeout on search must reject, never return null.
    globalThis.__still.fetch = async (url, opts) => {
      seenTimeouts.push(opts && opts.timeoutMs);
      const err = new Error("HTTP request timed out");
      err.code = "NetworkTimeout";
      throw err;
    };
    await assert.rejects(
      () => anikoto.resolveAnime({ anilist_id: 1, title: "Transient Title", title_hints: [], season: 1 }),
      (err) => err && err.code === "NetworkTimeout"
    );
    assert.ok(seenTimeouts.every((t) => t > 0 && t <= 5000), "AniKoto timeout must be <= 5000ms: " + JSON.stringify(seenTimeouts));

    // HTTP 200 with no matching cards is verified absence -> returns null.
    globalThis.__still.fetch = async (url) => ({
      ok: true, status: 200, url,
      headers: { get: () => null, raw: () => ({}) },
      text: async () => "<html><body>No results</body></html>",
      json: async () => ({})
    });
    const empty = await anikoto.resolveAnime({ anilist_id: 2, title: "No Match", title_hints: [], season: 1 });
    assert.equal(empty, null);

    // First getEpisodes call hits 503 -> must throw and NOT cache empty detail.
    let detailAttempt = 0;
    globalThis.__still.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/watch/transient-slug")) {
        detailAttempt++;
        if (detailAttempt === 1) {
          return {
            ok: false, status: 503, url,
            headers: { get: () => null, raw: () => ({}) },
            text: async () => "",
            json: async () => ({})
          };
        }
        return {
          ok: true, status: 200, url,
          headers: { get: () => null, raw: () => ({}) },
          text: async () => '<h1 class="title d-title">Recovered</h1><div data-id="99"></div>',
          json: async () => ({})
        };
      }
      if (u.includes("/ajax/episode/list/99")) {
        return {
          ok: true, status: 200, url,
          headers: { get: () => null, raw: () => ({}) },
          text: async () => JSON.stringify({ ok: true, result: '<a data-id="1" data-ids="s1" data-num="1" data-sub="1" data-dub="0" title="Ep 1">Ep 1</a>' }),
          json: async () => ({ ok: true, result: '<a data-id="1" data-ids="s1" data-num="1" data-sub="1" data-dub="0" title="Ep 1">Ep 1</a>' })
        };
      }
      return prevFetch(url);
    };
    await assert.rejects(() => anikoto.getEpisodes({ provider_anime_id: "transient-slug" }));
    const recovered = await anikoto.getEpisodes({ provider_anime_id: "transient-slug" });
    assert.equal(recovered.length, 1);
    assert.equal(detailAttempt, 2);
  } finally {
    globalThis.__still.fetch = prevFetch;
  }
});

test("resolveAnime decodes numeric HTML entities (&#039;, &#x27;) and uses anikototv.bz", async () => {
  const prevFetch = globalThis.__still.fetch;
  const seenUrls = [];
  try {
    globalThis.__still.fetch = async (url) => {
      seenUrls.push(String(url));
      return {
        ok: true, status: 200, url,
        headers: { get: () => null, raw: () => ({}) },
        text: async () =>
          '<div class="item"><a href="https://anikototv.bz/watch/frieren-c6fbj/ep-1">' +
          '<div class="name d-title">Frieren: Beyond Journey&#039;s End</div></a></div>',
        json: async () => ({})
      };
    };
    const match = await anikoto.resolveAnime({
      anilist_id: 154587,
      title: "Frieren: Beyond Journey's End",
      title_hints: [],
      season: 1
    });
    assert.ok(match);
    assert.equal(match.provider_anime_id, "frieren-c6fbj");
    assert.equal(match.title, "Frieren: Beyond Journey's End");
    assert.ok(seenUrls[0].startsWith("https://anikototv.bz/"));
  } finally {
    globalThis.__still.fetch = prevFetch;
  }
});

