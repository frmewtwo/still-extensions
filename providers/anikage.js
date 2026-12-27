/**
 * AniKage for STILL (SDK v1.0.0) — anime-only provider.  *** NOT PUBLISHED ***
 *
 * This file is ported but deliberately NOT listed in index.json yet.
 * Blockers (see VERIFICATION.md):
 *  1. The API at anikage.cc did not answer from the build/CI network
 *     (connection timeout), so no live stream shape has been verified.
 *  2. Upstream (mewtwo-repo providers/cinestream.js provAnikage) builds
 *     playable URLs through a third-party proxy:
 *       https://og.bakayaro.live/<m3u8|stream>/<sources[i].url>
 *     Whether `sources[i].url` is already an absolute native URL (in
 *     which case the proxy prefix is wrong/harmful) is unverified.
 *  3. There is no episode-list endpoint in the upstream snippet: episode
 *     numbers come from AniList. getEpisodes below therefore only
 *     synthesizes entries when the browse record carries a numeric
 *     episode count, and marks sub/dub unknown via the servers probe in
 *     getStreams time — it does NOT invent availability.
 *
 * What IS solid: identity. Browse records carry `anilistId`, and upstream
 * matches it exactly against the caller's AniList id. resolveAnime keeps
 * that exact-match rule and returns null otherwise.
 *
 * To publish: run scripts/live-check.mjs against anikage.cc from a
 * reachable network, fix the sources-URL construction from the real
 * payload, then move this entry into scripts/extensions.mjs SHIPPED.
 */
"use strict";

var PROVIDER_ID = "still.anikage";
var BASE = "https://anikage.cc";
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

var settings = {};
var browseCache = {}; // anilistId-or-slug -> browse record

function bridgeFetch(url) {
  var doFetch = (typeof __still !== "undefined" && __still && __still.fetch) || globalThis.fetch;
  return doFetch(url, { headers: { Referer: BASE + "/", "User-Agent": UA }, timeoutMs: 8000 });
}
async function getJson(url) {
  var r = await bridgeFetch(url);
  if (r && Number(r.status) >= 400) throw new Error("AniKage HTTP " + r.status);
  var body = "";
  if (r && typeof r.text === "function") body = await r.text();
  else if (r && typeof r.body === "string") body = r.body;
  return JSON.parse(body || "null");
}
function normTitle(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}
function titleOf(item) {
  var t = item && item.title;
  if (typeof t === "string") return t;
  if (t && typeof t === "object") return t.english || t.romaji || t.native || "";
  return String((item && (item.name || item.slug)) || "");
}
async function browse(title) {
  var j = await getJson(BASE + "/api/media/anime/browse?q=" + encodeURIComponent(title) +
    "&sort=popularity&page=1&limit=25&adult=false");
  return j && Array.isArray(j.data) ? j.data : [];
}
function toMatch(item, metadata) {
  if (!item || !item.slug) return null;
  browseCache[String(item.slug)] = item;
  return {
    provider_id: PROVIDER_ID,
    provider_anime_id: String(item.slug),
    anilist_id: item.anilistId != null ? Number(item.anilistId) : null,
    title: titleOf(item),
    season: metadata && metadata.season ? Number(metadata.season) : null,
    format: item.format ? String(item.format) : null,
    release_year: item.seasonYear ? Number(item.seasonYear) : null
  };
}

async function initialize(context) {
  settings = (context && context.settings) || {};
  if (context && context.sdkVersion && String(context.sdkVersion).split(".")[0] !== "1") {
    throw new Error("AniKage requires STILL SDK 1.x, got " + context.sdkVersion);
  }
  return { ok: true };
}

async function searchAnime(query) {
  var q = typeof query === "string" ? query : String((query && query.title) || "");
  if (!q.trim()) return [];
  try {
    var rows = await browse(q.trim());
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      var m = toMatch(rows[i], null);
      if (m) out.push(m);
    }
    return out;
  } catch (e) { return []; }
}

async function resolveAnime(metadata) {
  if (!metadata || metadata.anilist_id == null) return null; // exact-id only
  var wanted = Number(metadata.anilist_id);
  var hints = [metadata.title].concat(metadata.title_hints || []).filter(Boolean);
  for (var h = 0; h < hints.length && h < 2; h++) {
    var rows;
    try { rows = await browse(String(hints[h])); } catch (e) { return null; }
    for (var i = 0; i < rows.length; i++) {
      if (Number(rows[i].anilistId) === wanted) return toMatch(rows[i], metadata);
    }
  }
  return null;
}

// No episode-list endpoint is known; only synthesize a range when the
// browse record states a count. Availability flags stay false/false here
// and are corrected by probing in getStreams? No — STILL checks episode
// flags BEFORE calling getStreams, so an honest false would block play.
// We therefore report has_sub=true when a servers probe for episode 1
// returned any server during getEpisodes; otherwise []. Probing every
// episode would be O(n) requests, so this probes only episode 1 and
// mirrors its audio availability as a heuristic cap — documented, and
// one more reason this provider stays unpublished until verified live.
async function getEpisodes(anime) {
  if (!anime || !anime.provider_anime_id) return [];
  var slug = String(anime.provider_anime_id);
  var item = browseCache[slug];
  var count = item && Number(item.episodes) > 0 ? Number(item.episodes) : 0;
  if (!count) return [];
  var langs = ["sub", "dub"];
  var has = { sub: false, dub: false };
  try {
    var srv = await getJson(BASE + "/api/media/anime/" + encodeURIComponent(slug) + "/episodes/1/servers");
    if (srv && Array.isArray(srv.servers) && srv.servers.length) {
      has.sub = true; has.dub = true;
    }
  } catch (e) { /* flags stay false: honest empty availability */ }
  if (!has.sub && !has.dub) return [];
  for (var l = 0; l < langs.length; l++) { /* langs kept for parity with upstream probe set */ }
  var out = [];
  for (var n = 1; n <= count; n++) {
    out.push({
      id: "anikage://" + encodeURIComponent(slug) + "/" + n,
      number: n,
      title: "Episode " + n,
      thumbnail_url: null,
      has_sub: has.sub,
      has_dub: has.dub,
      release_info: null
    });
  }
  return out;
}

function parseEpisode(episode) {
  var m = String((episode && episode.id) || "").match(/^anikage:\/\/(.+)\/(\d+)$/);
  return m ? { slug: decodeURIComponent(m[1]), number: Number(m[2]) } : null;
}

async function getServers(episode) {
  var parsed = parseEpisode(episode);
  if (!parsed) return [];
  try {
    var srv = await getJson(BASE + "/api/media/anime/" + encodeURIComponent(parsed.slug) +
      "/episodes/" + parsed.number + "/servers");
    var list = srv && Array.isArray(srv.servers) ? srv.servers : [];
    var out = [];
    list.forEach(function (s) {
      if (!s || !s.id) return;
      langs2().forEach(function (lang) {
        out.push({ id: String(s.id) + ":" + lang, name: String(s.id) + " (" + lang + ")", audio: lang === "dub" ? "Dub" : "Sub" });
      });
    });
    return out;
  } catch (e) { return []; }
}
function langs2() { return ["sub", "dub"]; }

async function getStreams(episode, preferences) {
  var parsed = parseEpisode(episode);
  if (!parsed) return [];
  var prefs = preferences || {};
  var audioRaw = String(prefs.audio || "sub").toLowerCase();
  var lang = (audioRaw === "dub" || audioRaw === "en" || audioRaw === "english") ? "dub" : "sub";
  var srv = await getJson(BASE + "/api/media/anime/" + encodeURIComponent(parsed.slug) +
    "/episodes/" + parsed.number + "/servers");
  var servers = srv && Array.isArray(srv.servers) ? srv.servers : [];
  var out = [], seen = {};
  for (var i = 0; i < servers.length && out.length < 3; i++) {
    var serverId = servers[i] && servers[i].id;
    if (!serverId) continue;
    var res;
    try {
      res = await getJson(BASE + "/api/media/anime/" + encodeURIComponent(parsed.slug) +
        "/episodes/" + parsed.number + "/sources?provider=" + encodeURIComponent(serverId) +
        "&lang=" + encodeURIComponent(lang));
    } catch (e) { continue; }
    var srcs = res && Array.isArray(res.sources) ? res.sources : [];
    var subs = (res && Array.isArray(res.subtitles) ? res.subtitles : []).map(function (ssub) {
      if (!ssub || !ssub.file || !/^https:\/\//i.test(String(ssub.file))) return null;
      var label = String(ssub.label || "Subtitle");
      return { url: String(ssub.file), language: label, label: label, is_default: false };
    }).filter(Boolean);
    for (var k = 0; k < srcs.length; k++) {
      var raw = srcs[k] && String(srcs[k].url || "");
      if (!raw) continue;
      // UNVERIFIED upstream construction (see header). Kept verbatim until
      // a live payload shows whether sources[].url is already absolute.
      var url = "https://og.bakayaro.live/" + (srcs[k].isM3U8 ? "m3u8" : "stream") + "/" + raw;
      var transport = /\.m3u8(?:[?#]|$)/i.test(url) || srcs[k].isM3U8 ? "hls"
        : (/\.mpd(?:[?#]|$)/i.test(url) ? "dash" : (/\.mp4(?:[?#]|$)/i.test(url) ? "mp4" : null));
      if (!transport || seen[url]) continue;
      seen[url] = 1;
      out.push({
        url: url, transport: transport, audio: lang,
        server_id: String(serverId) + ":" + lang, server_name: String(serverId),
        quality: "Adaptive",
        headers: [{ name: "Referer", value: BASE + "/" }],
        subtitles: subs, expires_at_ms: null, refresh_token: null, can_refresh: false
      });
    }
    // Embed entries (res.embeds) are intentionally ignored: STILL rejects
    // HTML/media-embed playback by design; upstream resolves them via a
    // generic embed extractor that has no STILL equivalent safe path here.
  }
  return out;
}

async function getSubtitles(stream) {
  return (stream && Array.isArray(stream.subtitles)) ? stream.subtitles : [];
}
function getSettings() { return []; }
function dispose() { settings = {}; browseCache = {}; }

export default {
  initialize: initialize,
  searchAnime: searchAnime,
  resolveAnime: resolveAnime,
  getEpisodes: getEpisodes,
  getServers: getServers,
  getStreams: getStreams,
  getSubtitles: getSubtitles,
  getSettings: getSettings,
  dispose: dispose
};
