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

var settings = {};
var apiCache = {}; // path -> {value, expiresAt}

function cfg(key, fallback) {
  var v = settings ? settings[key] : null;
  return v == null || v === "" ? fallback : v;
}
function maxAttempts() {
  var n = parseInt(cfg("maxServers", "5"), 10);
  if (!isFinite(n)) n = 5;
  return Math.max(1, Math.min(8, n));
}
function qualityPreference() {
  return String(cfg("qualityPreference", "auto") || "auto").toLowerCase();
}
function providerOrder() {
  var list = String(cfg("providerOrder", "") || "")
    .split(/[,\n;]+/).map(function (x) { return x.trim().toLowerCase(); })
    .filter(Boolean);
  return list.length ? list : DEFAULT_PROVIDER_ORDER.slice();
}

// ---- HTTP via STILL native bridge -----------------------------------------
// Mirrors are tried in order; only a network/5xx/429 failure rotates host
// (same policy as upstream). Responses are cached in-memory for 60s so a
// resolve+episodes pair costs one request per path on a warm runtime.
var PER_MIRROR_TIMEOUT_MS = 4000;
var API_GET_BUDGET_MS = 9000;

function classifyHttpError(status, message, causeCode) {
  var e = new Error(message);
  var s = Number(status) || 0;
  if (s) e.status = s;
  if (causeCode) {
    e.code = causeCode;
  } else if (s === 408) {
    e.code = "NetworkTimeout";
  } else if (s === 429) {
    e.code = "RateLimited";
  } else if (s === 404) {
    e.code = "NotFound";
  } else if (!s && /timed?\s*out/i.test(String(message || ""))) {
    e.code = "NetworkTimeout";
  } else {
    e.code = "ProviderUnavailable";
  }
  return e;
}

function fetchText(url, timeoutMs) {
  var doFetch = (typeof __still !== "undefined" && __still && __still.fetch) || globalThis.fetch;
  var bounded = Math.max(500, Math.min(PER_MIRROR_TIMEOUT_MS, Number(timeoutMs) || PER_MIRROR_TIMEOUT_MS));
  return doFetch(url, { headers: API_HEADERS, timeoutMs: bounded }).then(function (r) {
    var status = Number(r && r.status || 0);
    if (status >= 400) {
      throw classifyHttpError(status, "HTTP " + status + " from " + url);
    }
    if (typeof r.text === "function") return r.text();
    if (typeof r.body === "string") return Promise.resolve(r.body);
    return Promise.resolve("");
  }, function (err) {
    var msg = String((err && err.message) || err || "Network request failed");
    var code = err && err.code ? String(err.code) : undefined;
    throw classifyHttpError(err && err.status, msg, code);
  });
}
function retryable(e) {
  var s = Number(e && e.status) || 0;
  return !s || s === 403 || s === 404 || s === 408 || s === 429 || s >= 500;
}
function apiGet(path, noCache, budgetMs) {
  var hit = !noCache && apiCache[path];
  if (hit && hit.expiresAt > Date.now()) return Promise.resolve(hit.value);
  var deadline = Date.now() + (Number(budgetMs) > 0 ? Number(budgetMs) : API_GET_BUDGET_MS);
  var idx = 0, lastError = null, sawNonNotFound = false;
  function next() {
    if (idx >= API_HOSTS.length) {
      if (!sawNonNotFound && lastError && Number(lastError.status) === 404) {
        return Promise.reject(lastError);
      }
      return Promise.reject(lastError || classifyHttpError(0, "All Miruro API mirrors failed for " + path));
    }
    var remaining = deadline - Date.now();
    if (remaining < 500) {
      return Promise.reject(lastError || classifyHttpError(0, "Miruro API mirror budget exhausted for " + path, "NetworkTimeout"));
    }
    var host = API_HOSTS[idx++];
    return fetchText(host + "/" + path, Math.min(PER_MIRROR_TIMEOUT_MS, remaining)).then(function (body) {
      var json;
      try { json = JSON.parse(body || "null"); }
      catch (e) { throw classifyHttpError(0, "Invalid JSON from Miruro API", "ProviderUnavailable"); }
      if (!json || typeof json !== "object") throw classifyHttpError(0, "Empty Miruro API response", "ProviderUnavailable");
      if (json.success === false) {
        throw classifyHttpError(0, String(json.message || json.error || "API failure"), "ProviderUnavailable");
      }
      var value = json.results && typeof json.results === "object" && !Array.isArray(json.results)
        ? json.results : json;
      apiCache[path] = { value: value, expiresAt: Date.now() + 60000 };
      return value;
    }).catch(function (e) {
      var status = Number(e && e.status) || 0;
      if (status !== 404) sawNonNotFound = true;
      lastError = e;
      if (idx < API_HOSTS.length && retryable(e)) return next();
      if (!sawNonNotFound && status === 404) throw e;
      throw e;
    });
  }
  return next();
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
function rankProvider(name, order) {
  var i = order.indexOf(String(name || "").toLowerCase());
  return i < 0 ? 999 : i;
}

// ---- SDK contract ----------------------------------------------------------
async function initialize(context) {
  settings = (context && context.settings) || {};
  if (context && context.sdkVersion && String(context.sdkVersion).split(".")[0] !== "1") {
    throw new Error("Miruro requires STILL SDK 1.x, got " + context.sdkVersion);
  }
  return { ok: true };
}

async function searchAnime(query) {
  var q = typeof query === "string" ? query : String((query && query.title) || "");
  q = q.trim();
  if (!q) return [];
  try {
    var payload = await apiGet("search?query=" + encodeURIComponent(q) + "&page=1&per_page=20");
    return itemsFrom(payload);
  } catch (e) {
    console.warn("Miruro search failed: " + String(e && e.message || e));
    return [];
  }
}

async function resolveAnime(metadata) {
  if (!metadata) return null;
  // Exact path: AniList id is the API's own id space. Verify via info/<id>
  // so a mirror answering for a different catalogue cannot fake a match.
  var wantedId = metadata.anilist_id ? Number(metadata.anilist_id) : 0;
  if (wantedId > 0) {
    try {
      var info = await apiGet("info/" + wantedId);
      var meta = info && info.data ? info.data : info;
      if (meta && meta.results && typeof meta.results === "object") meta = meta.results;
      var gotId = meta && meta.id != null ? Number(meta.id) : wantedId;
      if (gotId !== wantedId) return null;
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
      return m;
    } catch (e) {
      if (e && Number(e.status) === 404 && e.code === "NotFound") {
        return null; // verified absence across all mirrors
      }
      throw e; // transient error: let host retry instead of negative-caching null
    }
  }
  // No AniList id: title search with normalized exact-title matching.
  var hints = [metadata.title].concat(metadata.title_hints || []).filter(Boolean);
  var seenHint = {};
  for (var h = 0; h < hints.length && h < 2; h++) {
    var hint = String(hints[h]).trim();
    if (!hint || seenHint[hint.toLowerCase()]) continue;
    seenHint[hint.toLowerCase()] = true;
    var found = itemsFrom(await apiGet("search?query=" + encodeURIComponent(hint) + "&page=1&per_page=20"))
      .filter(function (m) { return normTitle(m.title) === normTitle(hint); });
    // Year/format are hard filters when both sides state them.
    found = found.filter(function (m) {
      if (metadata.release_year && m.release_year && Number(metadata.release_year) !== m.release_year) return false;
      if (metadata.format && m.format &&
          String(metadata.format).toLowerCase() !== String(m.format).toLowerCase()) return false;
      return true;
    });
    if (found.length) {
      var match = found[0];
      match.season = metadata.season || null;
      return match;
    }
  }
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
  if (!anime || !anime.provider_anime_id) return [];
  var animeId = Number(anime.provider_anime_id);
  if (!isFinite(animeId)) {
    var m = String(anime.provider_anime_id).match(/\d+/);
    animeId = m ? Number(m[0]) : 0;
  }
  if (!animeId) return [];
  var payload = await apiGet("episodes/" + animeId);
  var unwrapped = payload && payload.results && payload.results.providers ? payload.results : payload;
  var providers = (unwrapped && unwrapped.providers) || {};
  var order = providerOrder();
  var names = Object.keys(providers).sort(function (a, b) {
    return rankProvider(a, order) - rankProvider(b, order);
  });
  var byNumber = {}; // number -> {number,title,thumbnail,sub:[],dub:[]}
  names.forEach(function (name) {
    var entry = providers[name] || {};
    var lists = entry.episodes || entry;
    ["sub", "dub"].forEach(function (category) {
      var rows = Array.isArray(lists[category]) ? lists[category] : [];
      rows.forEach(function (ep) {
        var number = Number(ep && (ep.number || ep.episode || ep.ep));
        if (!(number > 0) || !isFinite(number)) return;
        var slot = byNumber[number] || (byNumber[number] = {
          number: number, title: "", thumbnail_url: null, sub: [], dub: []
        });
        if (!slot.title) slot.title = String(ep.title || ("Episode " + number));
        if (!slot.thumbnail_url) slot.thumbnail_url = ep.image || ep.thumbnail || null;
        slot[category].push(episodeOptions(name, ep, category, animeId));
      });
    });
  });
  return Object.keys(byNumber).map(Number).sort(function (a, b) { return a - b; })
    .map(function (number) {
      var s = byNumber[number];
      return {
        id: "miruro://episode/" + encodeURIComponent(JSON.stringify({
          animeId: animeId, number: number, sub: s.sub, dub: s.dub
        })),
        number: number,
        title: s.title || ("Episode " + number),
        thumbnail_url: s.thumbnail_url,
        has_sub: s.sub.length > 0,
        has_dub: s.dub.length > 0,
        release_info: null
      };
    });
}

function decodeEpisode(episode) {
  var id = String((episode && episode.id) || "");
  var m = id.match(/^miruro:\/\/episode\/(.+)$/);
  if (!m) return null;
  try {
    var parsed = JSON.parse(decodeURIComponent(m[1]));
    if (!parsed || !parsed.animeId) return null;
    return parsed;
  } catch (e) { return null; }
}

async function getServers(episode) {
  var parsed = decodeEpisode(episode);
  if (!parsed) return [];
  var order = providerOrder();
  var out = [];
  ["sub", "dub"].forEach(function (category) {
    (parsed[category] || []).slice().sort(function (a, b) {
      return rankProvider(a.provider, order) - rankProvider(b.provider, order);
    }).forEach(function (opt) {
      out.push({
        id: opt.provider + ":" + category,
        name: opt.provider + " (" + category + ")",
        audio: category === "dub" ? "Dub" : "Sub"
      });
    });
  });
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
function mapSubtitleList(list) {
  if (!Array.isArray(list)) return [];
  var out = [];
  list.forEach(function (sub) {
    if (!sub) return;
    var kind = String(sub.kind || "").trim().toLowerCase();
    if (kind && kind !== "captions" && kind !== "subtitles") return;
    var url = String(sub.url || sub.file || "");
    if (!/^https:\/\//i.test(url)) return;
    var label = String(sub.label || sub.title || sub.language || sub.lang || sub.srclang || "Subtitle");
    out.push({
      url: url.split("#")[0],
      language: inferSubtitleLanguage(sub.language || sub.lang || sub.srclang || "", label),
      label: label,
      format: normalizeSubtitleFormat(sub),
      is_default: !!(sub.isDefault || sub.is_default || sub.default)
    });
  });
  return out;
}
function collectSubtitles(sources) {
  var out = [], seen = {};
  (sources || []).forEach(function (src) {
    if (!src || typeof src !== "object") return;
    var lists = [];
    if (Array.isArray(src.subtitles)) lists.push(src.subtitles);
    if (Array.isArray(src.tracks)) lists.push(src.tracks);
    lists.forEach(function (list) {
      mapSubtitleList(list).forEach(function (s) {
        var k = s.url + "\n" + s.label;
        if (!seen[k]) { seen[k] = 1; out.push(s); }
      });
    });
  });
  return out;
}

function mapStreams(payload) {
  var data = payload && payload.results && typeof payload.results === "object" ? payload.results : payload;
  var streams = [];
  if (Array.isArray(data)) streams = data;
  else if (Array.isArray(data && data.streams)) streams = data.streams;
  else if (data && data.bestStream && data.bestStream.url) streams = [data.bestStream].concat(data.streams || []);
  else if (data && data.stream && data.stream.url) streams = [data.stream];
  // Merge subtitles AND tracks at every level: an empty [] in one must
  // never shadow a populated sibling (payload, unwrapped data, or stream).
  var responseSubtitles = collectSubtitles([payload, data]);
  var globalReferer = (data && (data.referer || data.referrer))
    || (payload && (payload.referer || payload.referrer)) || null;
  var out = [], seen = {};
  streams.forEach(function (stream) {
    if (!stream) return;
    var url = String(stream.url || stream.file || "").split("#")[0];
    if (!/^https:\/\//i.test(url)) return;
    var transport = transportOf(stream, url);
    if (!transport) return; // drop embed/html entries: STILL is native-only
    if (seen[url]) return;
    seen[url] = true;
    var headers = [];
    var raw = stream.headers && typeof stream.headers === "object" ? stream.headers : {};
    Object.keys(raw).forEach(function (name) {
      if (!FORBIDDEN_HEADERS[String(name).toLowerCase()]) {
        headers.push({ name: String(name), value: String(raw[name]) });
      }
    });
    var referer = stream.referer || globalReferer;
    var hasReferer = headers.some(function (h) { return h.name.toLowerCase() === "referer"; });
    if (referer && !hasReferer) headers.push({ name: "Referer", value: String(referer) });
    var streamSubtitles = collectSubtitles([stream]);
    var mergedSubs = streamSubtitles.slice();
    var subSeen = {};
    mergedSubs.forEach(function (s) { subSeen[s.url + "\n" + s.label] = 1; });
    responseSubtitles.forEach(function (s) {
      var k = s.url + "\n" + s.label;
      if (!subSeen[k]) { subSeen[k] = 1; mergedSubs.push(s); }
    });
    out.push({
      url: url,
      transport: transport,
      audio: "", // filled by caller (requested category)
      server_id: null,
      server_name: null,
      quality: String(stream.quality || stream.label || stream.resolution || "Adaptive"),
      headers: headers,
      subtitles: mergedSubs,
      expires_at_ms: null,
      refresh_token: null,
      can_refresh: false
    });
  });
  // Preferred-quality ordering (stable for everything else).
  var pref = qualityPreference();
  if (pref !== "auto" && out.length > 1) {
    var wanted = parseInt(pref, 10);
    if (wanted) {
      out = out.map(function (s, i) {
        var mm = String(s.quality).match(/(\d{3,4})\s*p/i);
        var h = mm ? Number(mm[1]) : 0;
        return { s: s, i: i, score: h ? Math.abs(h - wanted) : 10000 };
      }).sort(function (a, b) { return a.score - b.score || a.i - b.i; })
        .map(function (r) { return r.s; });
    }
  }
  return out;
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
  return [
    watch,
    "stream?provider=" + provider + "&anilistId=" + animeId + "&category=" + category +
      "&slug=" + slug + "&quality=" + encodeURIComponent(qualityPreference()),
    "sources?episodeId=" + encodeURIComponent(watch) + "&provider=" + provider +
      "&anilistId=" + animeId + "&category=" + category
  ];
}

async function getStreams(episode, preferences) {
  var parsed = decodeEpisode(episode);
  if (!parsed || !episode) return [];
  var prefs = preferences || {};
  var audioRaw = String(prefs.audio || "sub").toLowerCase();
  var category = audioRaw === "dub" || audioRaw === "en" || audioRaw === "english" ? "dub" : "sub";
  // Never substitute the other audio track: host enforces this too, but we
  // must not even attempt it.
  if (category === "sub" && episode.has_sub === false) return [];
  if (category === "dub" && episode.has_dub === false) return [];
  var options = (parsed[category] || []).slice();
  var order = providerOrder();
  options.sort(function (a, b) {
    return rankProvider(a.provider, order) - rankProvider(b.provider, order);
  });
  // Honor an explicit server pick first, then bounded fallback.
  var wantedServer = prefs.server_id ? String(prefs.server_id) : "";
  if (wantedServer) {
    var wantProvider = wantedServer.split(":")[0];
    options.sort(function (a, b) {
      var aw = a.provider === wantProvider ? 0 : 1;
      var bw = b.provider === wantProvider ? 0 : 1;
      return aw - bw || rankProvider(a.provider, order) - rankProvider(b.provider, order);
    });
  }
  var attempts = Math.min(options.length, maxAttempts());
  for (var i = 0; i < attempts; i++) {
    var option = options[i];
    var epRef = { animeId: parsed.animeId, category: category };
    var paths = watchPaths(epRef, option);
    for (var p = 0; p < paths.length; p++) {
      try {
        var payload = await apiGet(paths[p], true);
        var mapped = mapStreams(payload);
        if (mapped.length) {
          mapped.forEach(function (s) {
            s.audio = category;
            s.server_id = option.provider + ":" + category;
            s.server_name = option.provider;
          });
          return mapped;
        }
      } catch (e) {
        console.warn("Miruro stream route failed (" + option.provider + "): " + String(e && e.message || e));
      }
    }
  }
  return [];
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

function dispose() {
  settings = {};
  apiCache = {};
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
  dispose: dispose
};
