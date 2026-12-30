/**
 * AniKoto for STILL (SDK v1.0.0) — anime-only provider.
 *
 * Adapted from mewtwo-repo providers/anikoto.js (MIT; upstream provider
 * adapted from the official Zangetsu provider, Spyou/zangetsu-providers).
 * See NOTICE.md. Logic preserved: AniKoto site search/detail/episode ajax,
 * per-episode encrypted server_ids blob, server list, embed extraction to a
 * plain native master .m3u8 (Vidtube plain, or MegaPlay/VidWish AES-CBC
 * `enc` decrypted with the player's own public TRUST_AES key/IV, pure JS).
 *
 * STILL differences from the upstream Zangetsu provider:
 *  - ESM default export implementing the STILL SDK contract (below).
 *  - fetch() follows the STILL bridge contract: resolves
 *    {status, text(), json(), headers.get()} — no r.body string.
 *  - htmlText() is implemented locally (Zangetsu injected it globally).
 *  - No fragment-tagging of stream URLs (STILL dedupes by URL; removing
 *    the tag keeps exactly the URL the CDN issued).
 *  - No subtitle-skew probing on the resolve path (kept out entirely:
 *    it cost an extra embed+getSources round-trip per server).
 *  - Bounded fallback: own servers first (max 6 for the requested audio);
 *    the mapper.nekostream.site extra-server API is only consulted when
 *    the episode's own servers yield nothing.
 *  - resolveAnime never fabricates an AniList id (the site exposes none)
 *    and refuses season mismatches instead of guessing (see below).
 */
"use strict";

var PROVIDER_ID = "still.anikoto";
var PROVIDER_NAME = "AniKoto";
var SITE = "https://anikototv.bz";
var API = "https://anikotoapi.site";
var MAPPER = "https://mapper.nekostream.site/api/mal/";
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0 Safari/537.36";
var MAX_SERVERS_PER_AUDIO = 6;
var MAX_MAPPER_SERVERS = 4;

var settings = {};
var detailCache = {}; // slug -> {animeId, title, year}
var serverListCache = {}; // episodeId -> [{type,linkId,name}]

function htmlText(s) {
  return String(s || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, function (_, n) {
      var code = parseInt(n, 10);
      return (code > 0 && code <= 0x10ffff) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-fA-F]+);/g, function (_, h) {
      var code = parseInt(h, 16);
      return (code > 0 && code <= 0x10ffff) ? String.fromCodePoint(code) : "";
    })
    .replace(/\s+/g, " ").trim();
}

// ---- HTTP via STILL native bridge -----------------------------------------
var REQUEST_TIMEOUT_MS = 5000;
var RESOLVE_BUDGET_MS = 9000;

function classifyFetchError(status, message, causeCode) {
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

function bridgeFetch(url, opts) {
  var doFetch = (typeof __still !== "undefined" && __still && __still.fetch) || globalThis.fetch;
  var effectiveOpts = opts || { timeoutMs: REQUEST_TIMEOUT_MS };
  if (effectiveOpts.timeoutMs == null) effectiveOpts.timeoutMs = REQUEST_TIMEOUT_MS;
  return doFetch(url, effectiveOpts);
}
function responseText(r) {
  if (!r) return Promise.resolve("");
  if (typeof r.text === "function") return r.text();
  if (typeof r.body === "string") return Promise.resolve(r.body);
  return Promise.resolve("");
}
function _getStrict(url, ref, xhr, timeoutMs) {
  var h = { "User-Agent": UA, Referer: ref || SITE + "/" };
  if (xhr) h["X-Requested-With"] = "XMLHttpRequest";
  var bounded = Math.max(500, Math.min(REQUEST_TIMEOUT_MS, Number(timeoutMs) || REQUEST_TIMEOUT_MS));
  return bridgeFetch(url, { headers: h, timeoutMs: bounded })
    .then(function (r) {
      var status = Number(r && r.status || 0);
      if (status >= 400) {
        throw classifyFetchError(status, "HTTP " + status + " from " + url);
      }
      return responseText(r);
    }, function (err) {
      var msg = String((err && err.message) || err || "Network request failed");
      var code = err && err.code ? String(err.code) : undefined;
      throw classifyFetchError(err && err.status, msg, code);
    });
}
function _get(url, ref, xhr, timeoutMs) {
  return _getStrict(url, ref, xhr, timeoutMs).catch(function () { return ""; });
}
function _json(url, ref) {
  return _get(url, ref).then(function (b) {
    try { return JSON.parse(b || "null"); } catch (e) { return null; }
  });
}
function _ajaxStrict(path, timeoutMs) {
  return _getStrict(SITE + path, SITE + "/", true, timeoutMs).then(function (b) {
    try {
      return JSON.parse(b || "null");
    } catch (e) {
      throw classifyFetchError(0, "Invalid JSON from AniKoto API", "ProviderUnavailable");
    }
  });
}
function _ajax(path) {
  return _ajaxStrict(path).catch(function () { return null; });
}

// ---- MegaPlay/VidWish AES-256-CBC `enc` (pure JS; player defaults) --------
var MEGA_AES_KEY = "i?LMTAx0Q6,:}50U";
var MEGA_AES_IV = "W0;27ToaUpl_P%'c";
function _sourcesUrl(base, dataId, type) {
  var path = /(?:megaplay|vidwish)\.[a-z]+/i.test(String(base || ""))
    ? "/stream/getSourcesNew" : "/stream/getSources";
  return base + path + "?id=" + encodeURIComponent(dataId) + "&type=" + encodeURIComponent(type);
}
function _padBytes(s, n) {
  var out = [], i;
  for (i = 0; i < n; i++) {
    var b = String(s || "");
    out[i] = i < b.length ? b.charCodeAt(i) & 0xff : 0;
  }
  return out;
}
var _B64B = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64ToBytes(b64) {
  var clean = String(b64 || "").replace(/-/g, "+").replace(/_/g, "/")
    .replace(/[^A-Za-z0-9+/=]/g, "");
  while (clean.length % 4 !== 0) clean += "=";
  var out = [], i, j;
  for (i = 0; i + 3 < clean.length + 1; i += 4) {
    var n = 0, pad = 0;
    for (j = 0; j < 4; j++) {
      var ch = clean.charAt(i + j);
      var v = ch === "=" ? 0 : _B64B.indexOf(ch);
      if (ch === "=") pad++;
      n = (n << 6) | (v < 0 ? 0 : v);
    }
    out.push((n >> 16) & 255);
    if (pad < 2) out.push((n >> 8) & 255);
    if (pad < 1) out.push(n & 255);
  }
  return out;
}
function _b64urlBytes(s) {
  var t = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  var pad = (4 - (t.length % 4)) % 4;
  while (pad--) t += "=";
  try { return base64ToBytes(t); } catch (e) { return []; }
}
function _decryptedPayload(j) {
  if (!j || !j.enc) return null;
  try {
    var ct = _b64urlBytes(j.enc);
    if (!ct.length || ct.length % 16 !== 0) return null;
    var pt = _bytesToStr(_aesCbcDecrypt(ct, _padBytes(MEGA_AES_KEY, 32), _padBytes(MEGA_AES_IV, 16)));
    var o = JSON.parse(pt);
    return o && typeof o === "object" ? o : null;
  } catch (e) { return null; }
}
function _fileOfPayload(p) {
  if (!p) return null;
  if (p.file) return p.file;
  var s = p.sources;
  return s ? (s.file || (s[0] && s[0].file)) : null;
}
function _fileFromSources(j) {
  return _fileOfPayload(j) || _fileOfPayload(_decryptedPayload(j));
}

// ---- title / season matching ------------------------------------------------
// AniKoto slugs/titles carry no AniList id and no reliable season number
// other than what the title itself states ("Season 2", "2nd Season", a
// trailing " 2"). resolveAnime therefore accepts a candidate only when:
//   tier 1: normalized full title exactly equals a hint (season/part is
//           part of both titles, e.g. AniList "… Part 2"), or
//   tier 2: base titles match after stripping a trailing season marker
//           AND the candidate's stated season equals the expected season
//           (an unmarked candidate counts as season 1).
// Anything else returns null. anilist_id is left null: unverified.
function normTitle(s) {
  return String(s || "").toLowerCase().replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}
var ROMAN = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
function parseSeasonMarker(norm) {
  var m;
  if ((m = norm.match(/\bseason (\d+)\b/))) return { season: Number(m[1]), base: norm.replace(/\s*\bseason \d+\b/g, " ").trim() };
  if ((m = norm.match(/\b(\d+)(?:st|nd|rd|th) season\b/))) return { season: Number(m[1]), base: norm.replace(/\s*\b\d+(?:st|nd|rd|th) season\b/g, " ").trim() };
  if ((m = norm.match(/\s+(\d+)$/)) && Number(m[1]) >= 2 && Number(m[1]) <= 10) {
    return { season: Number(m[1]), base: norm.slice(0, m.index).trim() };
  }
  if ((m = norm.match(/\s+(x|ix|viii|vii|vi|iv|v|iii|ii)$/)) && ROMAN[m[1]] >= 2) {
    return { season: ROMAN[m[1]], base: norm.slice(0, m.index).trim() };
  }
  return { season: 1, base: norm };
}
function hasSequelMarker(norm) {
  return /\b(?:part|cour|season) \d+\b/.test(norm)
    || /\b\d+(?:st|nd|rd|th) season\b/.test(norm)
    || /\s\d+$/.test(norm) || /\s(?:ii|iii|iv|v|vi|vii|viii|ix|x)$/.test(norm);
}
function pickCandidate(cards, metadata) {
  var hints = [metadata.title].concat(metadata.title_hints || []).filter(Boolean)
    .map(function (h) { return normTitle(h); }).filter(Boolean);
  var expectedSeason = metadata.season ? Number(metadata.season) : 1;
  var i, c, norm;
  for (i = 0; i < cards.length; i++) { // tier 1: exact full title
    c = cards[i]; norm = normTitle(c.title);
    if (hints.indexOf(norm) < 0) continue;
    // Exact title is season-safe only when its stated season agrees with
    // the expected season, or the title itself carries a sequel marker
    // (AniList named this exact sequel entry, e.g. "… Part 2"). An
    // unmarked title asked at season>=2 is the S1 entry: refusing it is
    // the honest answer (tier 2 may still find the marked sequel).
    if (parseSeasonMarker(norm).season === expectedSeason || hasSequelMarker(norm)) return c;
  }
  for (i = 0; i < cards.length; i++) { // tier 2: base + stated season
    c = cards[i]; norm = normTitle(c.title);
    var parsed = parseSeasonMarker(norm);
    if (parsed.season !== expectedSeason) continue;
    for (var h = 0; h < hints.length; h++) {
      var hintParsed = parseSeasonMarker(hints[h]);
      var hintBase = hintParsed.base || hints[h];
      if (parsed.base === hintBase) {
        // If the hint itself stated a different season, tier-1 would have
        // matched already; require the hint's stated season to agree too.
        if (hintParsed.season !== expectedSeason && norm !== hints[h]) continue;
        return c;
      }
    }
  }
  return null;
}

// ---- search -----------------------------------------------------------------
function _slugFromWatch(href) {
  var m = String(href || "").match(/\/watch\/([^/"?#]+)/);
  return m ? m[1] : null;
}
function _yearOf(html) {
  var m = String(html || "").match(/(19|20)\d{2}/);
  return m ? Number(m[0]) : null;
}
async function scrapeSearch(query, timeoutMs) {
  var url = SITE + "/filter?keyword=" + encodeURIComponent(query) + "&page=1";
  var html;
  try {
    html = await _getStrict(url, SITE + "/", false, timeoutMs);
  } catch (e) {
    if (e && Number(e.status) === 404 && e.code === "NotFound") return [];
    throw e;
  }
  var out = [], seen = {};
  var chunks = String(html || "").split('<div class="item');
  for (var i = 1; i < chunks.length; i++) {
    var c = chunks[i];
    var slug = _slugFromWatch((c.match(/href="([^"]*\/watch\/[^"]+)"/) || [])[1]);
    if (!slug || seen[slug]) continue;
    var title = (c.match(/class="name d-title"[^>]*>([^<]+)</) || [])[1]
      || (c.match(/data-jp="([^"]+)"/) || [])[1];
    if (!title) continue;
    seen[slug] = 1;
    out.push({ slug: slug, title: htmlText(title) });
  }
  return out;
}
function toMatch(card) {
  return {
    provider_id: PROVIDER_ID,
    provider_anime_id: card.slug,
    anilist_id: null, // AniKoto exposes no AniList mapping; never fabricated
    title: card.title,
    season: parseSeasonMarker(normTitle(card.title)).season,
    format: null,
    release_year: null
  };
}
async function searchAnime(query) {
  var q = typeof query === "string" ? query : String((query && query.title) || "");
  q = q.trim();
  if (!q) return [];
  var cards = await scrapeSearch(q, REQUEST_TIMEOUT_MS);
  return cards.map(toMatch);
}
async function resolveAnime(metadata) {
  if (!metadata) return null;
  var hints = [metadata.title].concat(metadata.title_hints || []).filter(Boolean);
  var tried = {};
  var deadline = Date.now() + RESOLVE_BUDGET_MS;
  var lastTransientError = null;
  for (var h = 0; h < hints.length && h < 2; h++) {
    var hint = String(hints[h]).trim();
    if (!hint || tried[hint.toLowerCase()]) continue;
    tried[hint.toLowerCase()] = true;
    var remaining = deadline - Date.now();
    if (remaining < 500) {
      throw lastTransientError || classifyFetchError(0, "AniKoto resolve budget exhausted", "NetworkTimeout");
    }
    var cards;
    try {
      cards = await scrapeSearch(hint, Math.min(REQUEST_TIMEOUT_MS, remaining));
    } catch (e) {
      lastTransientError = e;
      continue;
    }
    var picked = pickCandidate(cards, metadata);
    if (!picked) continue;
    var match = toMatch(picked);
    // Season is only asserted when the title itself stated it or tier-1
    // exact-title matched; otherwise leave the caller's season untouched
    // would still be a claim — so report the title-derived season only.
    if (metadata.season && match.season !== Number(metadata.season) &&
        normTitle(picked.title) !== normTitle(hint)) {
      continue;
    }
    return match;
  }
  if (lastTransientError) throw lastTransientError;
  return null;
}

// ---- detail + episodes -------------------------------------------------------
function _cleanTitle(og) {
  var t = String(og || "");
  t = t.replace(/\s*[|-]\s*Anikoto.*$/i, "");
  t = t.replace(/^Watch\s+/i, "").replace(/^Anime\s+/i, "");
  t = t.replace(/\s+Anime\s+Online.*$/i, "");
  t = t.replace(/\s+Watch\s+Online.*$/i, "");
  t = t.replace(/\s+Online\s+(with|free)\b.*$/i, "");
  return t.trim();
}
function _epUrl(cat, serverIds, sub, dub, num, token) {
  return "anikoto://" + cat + "/" + encodeURIComponent(serverIds) + "/"
    + (sub ? 1 : 0) + (dub ? 1 : 0) + "/" + num
    + (token ? "/" + token : "");
}
async function fetchDetail(slug) {
  if (detailCache[slug]) return detailCache[slug];
  var html = await _getStrict(SITE + "/watch/" + encodeURIComponent(slug), SITE + "/");
  var animeId = (html.match(/data-id="(\d+)"/) || [])[1];
  var title = htmlText((html.match(/<h1[^>]*class="[^"]*d-title[^"]*"[^>]*>([^<]+)<\/h1>/) || [])[1] || "").trim()
    || _cleanTitle((html.match(/og:title"\s+content="([^"]+)"/) || [])[1]) || slug;
  var detail = { slug: slug, animeId: animeId || null, title: title, year: _yearOf(html), episodes: [] };
  if (animeId) {
    var j = await _ajaxStrict("/ajax/episode/list/" + animeId);
    var lhtml = (j && typeof j.result === "string") ? j.result : "";
    var re = /<a\b([^>]*\bdata-id="\d+"[^>]*)>/g, m;
    while ((m = re.exec(lhtml)) !== null) {
      var attrs = m[1];
      var serverIds = (attrs.match(/data-ids="([^"]+)"/) || [])[1];
      if (!serverIds) continue; // no servers → not playable
      var num = parseInt((attrs.match(/data-num="(\d+)"/) || [])[1] || "0", 10);
      var sub = (attrs.match(/data-sub="(\d+)"/) || [])[1] === "1";
      var dub = (attrs.match(/data-dub="(\d+)"/) || [])[1] === "1";
      if (!sub && !dub) continue;
      var epMal = (attrs.match(/data-mal="(\d+)"/) || [])[1];
      var epSlug = (attrs.match(/data-slug="([^"]+)"/) || [])[1];
      var epTs = (attrs.match(/data-timestamp="(\d+)"/) || [])[1];
      var token = (epMal && epSlug && epTs)
        ? (epMal + "/" + encodeURIComponent(epSlug) + "/" + epTs) : null;
      var title2 = (attrs.match(/title="([^"]+)"/) || [])[1];
      detail.episodes.push({
        id: _epUrl("sub", serverIds, sub, dub, num, token),
        number: num,
        title: title2 ? htmlText(title2).trim() : ("Episode " + num),
        thumbnail_url: null,
        has_sub: sub,
        has_dub: dub,
        release_info: null
      });
    }
  }
  if (detail.episodes.length) detailCache[slug] = detail;
  return detail;
}
async function getEpisodes(anime) {
  if (!anime || !anime.provider_anime_id) return [];
  var detail = await fetchDetail(String(anime.provider_anime_id));
  return detail.episodes;
}

// ---- servers ------------------------------------------------------------------
function _parseServers(html) {
  var source = String(html || ""), servers = [], seen = {};
  var tagRe = /<\/?([a-z][a-z0-9:-]*)\b([^>]*)>/gi;
  var stack = [], match;
  function attr(attrs, name) {
    var re = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g, m;
    while ((m = re.exec(attrs || "")) !== null) {
      if (m[1].toLowerCase() === name.toLowerCase()) return m[2] !== undefined ? m[2] : m[3];
    }
    return "";
  }
  function visible(raw) { return htmlText(
    String(raw || "").replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
      .replace(/<style\b[\s\S]*?<\/style\s*>/gi, "")); }
  while ((match = tagRe.exec(source)) !== null) {
    var full = match[0], tag = match[1].toLowerCase(), attrs = match[2] || "";
    if (full.charAt(1) === "/") {
      for (var si = stack.length - 1; si >= 0; si--) {
        if (stack[si].tag === tag) { stack.length = si; break; }
      }
      continue;
    }
    var node = { tag: tag, attrs: attrs, start: match.index };
    if (tag === "li") {
      var closeRe = /<\/li\s*>/ig;
      closeRe.lastIndex = tagRe.lastIndex;
      var close = closeRe.exec(source);
      var inner = close ? source.slice(tagRe.lastIndex, close.index) : "";
      var id = attr(attrs, "data-link-id");
      if (!id) id = attr(inner, "data-link-id");
      if (id && !/download-icon/i.test(attrs + " " + inner)) {
        var type = attr(attrs, "data-type");
        if (!type) {
          for (var ai = stack.length - 1; ai >= 0; ai--) {
            type = attr(stack[ai].attrs, "data-type") || attr(stack[ai].attrs, "type");
            if (type) break;
          }
        }
        if (!type) {
          var before = source.slice(0, match.index), types = /(?:data-type|type)\s*=\s*["'](sub|hsub|dub)["']/gi, tm, last = "";
          while ((tm = types.exec(before)) !== null) last = tm[1];
          type = last || "sub";
        }
        type = String(type).toLowerCase();
        if (type !== "sub" && type !== "hsub" && type !== "dub") type = /dub/i.test(type) ? "dub" : "sub";
        var name = visible(inner);
        var key = [type, id, name].join("\n");
        if (!seen[key]) {
          seen[key] = true;
          servers.push({ type: type, linkId: id, name: name || ("Server " + id) });
        }
      }
    }
    if (!/^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(tag) && !/\/\s*>$/.test(full)) stack.push(node);
  }
  if (!servers.length) {
    var groups = /data-type\s*=\s*["'](sub|hsub|dub)["']([\s\S]*?)(?=data-type\s*=\s*["'](?:sub|hsub|dub)["']|$)/gi, group;
    while ((group = groups.exec(source)) !== null) {
      var links = /data-link-id\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/[^>]+>/gi, link;
      while ((link = links.exec(group[2])) !== null) {
        var label = visible(link[2]), id = link[1], type = group[1].toLowerCase();
        var key2 = [type, id, label].join("\n");
        if (!seen[key2]) { seen[key2] = true; servers.push({ type: type, linkId: id, name: label || ("Server " + id) }); }
      }
    }
  }
  return servers;
}
function _srvRank(name) {
  var n = String(name || "").toLowerCase();
  if (n.indexOf("vidplay") > -1) return 0;
  if (n.indexOf("vidstream") > -1) return 1;
  if (n.indexOf("hd") > -1) return 2;
  if (n.indexOf("vidcloud") > -1) return 3;
  return 5;
}
function parseEpisodeId(episodeId) {
  var raw = String(episodeId || "").replace("anikoto://", "");
  var parts = raw.split("/");
  return {
    serverIds: parts[1] ? decodeURIComponent(parts[1]) : "",
    sub: parts[2] ? parts[2].charAt(0) === "1" : true,
    dub: parts[2] ? parts[2].charAt(1) === "1" : false,
    token: (parts[4] && parts[5] && parts[6]) ? (parts[4] + "/" + parts[5] + "/" + parts[6]) : null
  };
}
async function fetchServers(episode) {
  var key = String((episode && episode.id) || "");
  if (serverListCache[key]) return serverListCache[key];
  var parsed = parseEpisodeId(key);
  if (!parsed.serverIds) return [];
  var j = await _ajaxStrict("/ajax/server/list?servers=" + encodeURIComponent(parsed.serverIds));
  var html = (j && typeof j.result === "string") ? j.result : "";
  var servers = _parseServers(html);
  servers.sort(function (a, b) {
    var r = _srvRank(a.name) - _srvRank(b.name);
    return r || String(a.type).localeCompare(String(b.type));
  });
  if (servers.length) serverListCache[key] = servers;
  return servers;
}
function audioOfServerType(type) {
  return type === "dub" ? "Dub" : "Sub"; // hsub is a sub cut
}
async function getServers(episode) {
  var servers = await fetchServers(episode);
  return servers.map(function (s) {
    return {
      id: s.linkId + ":" + (s.type === "dub" ? "dub" : "sub"),
      name: s.name,
      audio: audioOfServerType(s.type)
    };
  });
}

// ---- stream extraction ---------------------------------------------------------
function _cutOf(embed) {
  return (String(embed || "").match(/\/(sub|hsub|dub)\/?(?:[?#]|$)/i) || [])[1] || null;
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
function _canonicalLangCode(code) {
  return String(code).split("-").map(function (p, i) {
    if (i === 0) return p.toLowerCase();
    if (p.length === 2) return p.toUpperCase();
    if (p.length === 4) return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
    return p.toLowerCase();
  }).join("-");
}
function _langFromCandidate(raw) {
  var s = String(raw || "").trim();
  if (!s) return null;
  var bare = s.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  var low = bare.toLowerCase();
  if (SUBTITLE_LANG_NAMES[low]) return SUBTITLE_LANG_NAMES[low];
  if (/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(bare)) return _canonicalLangCode(bare);
  var first = low.split(/[\s_/]+/)[0];
  if (first && SUBTITLE_LANG_NAMES[first]) return SUBTITLE_LANG_NAMES[first];
  return null;
}
function _inferSubtitleLanguage(rawLang, label) {
  return _langFromCandidate(rawLang) || _langFromCandidate(label)
    || String(rawLang || "").trim() || String(label || "").trim() || "und";
}
function _subtitleFormatFromUrl(url) {
  var path = String(url || "").split(/[?#]/)[0].toLowerCase();
  var m = path.match(/\.(vtt|srt|ass|ssa|ttml|xml)$/);
  if (!m) return null;
  return m[1] === "xml" ? "ttml" : m[1];
}
function _specificSubtitleFormat(declared) {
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
function _normalizeSubtitleFormat(a, b) {
  var declared = "", url = "";
  if (a && typeof a === "object") {
    declared = a.format || a.type || a.mime || a.mimeType || "";
    url = a.url || a.file || b || "";
  } else {
    declared = a || "";
    url = b || "";
  }
  return _specificSubtitleFormat(declared) || _subtitleFormatFromUrl(url);
}
async function extractPlayer(embed, cat, serverName, server) {
  var base = (embed.match(/^(https?:\/\/[^/]+)/) || [])[1] || "https://vidtube.site";
  var type = _cutOf(embed) || cat;
  var mhtml = await _get(embed, SITE + "/");
  var dataId = (mhtml.match(/data-id="(\d+)"/) || [])[1];
  if (!dataId) throw new Error("AniKoto: no embed id");
  var r = await bridgeFetch(_sourcesUrl(base, dataId, type), {
    headers: { "User-Agent": UA, Referer: embed, "X-Requested-With": "XMLHttpRequest" },
    timeoutMs: REQUEST_TIMEOUT_MS
  });
  var body = await responseText(r);
  var j;
  try { j = JSON.parse(body || "null"); } catch (e) { throw new Error("AniKoto: bad getSources"); }
  var file = _fileFromSources(j);
  if (!file || !/^https:\/\//i.test(file)) throw new Error("AniKoto: no native stream file");
  var url = String(file).split("#")[0];
  var transport = /\.m3u8(?:[?#]|$)/i.test(url) ? "hls" : (/\.mpd(?:[?#]|$)/i.test(url) ? "dash" : (/\.mp4(?:[?#]|$)/i.test(url) ? "mp4" : null));
  if (!transport) throw new Error("AniKoto: unsupported stream container");
  var subtitles = [];
  var seenSub = {};
  var payloads = [j, _decryptedPayload(j)];
  for (var pi = 0; pi < payloads.length; pi++) {
    var p = payloads[pi];
    if (!p) continue;
    var both = [];
    if (Array.isArray(p.tracks)) both = both.concat(p.tracks);
    if (Array.isArray(p.subtitles)) both = both.concat(p.subtitles);
    for (var i = 0; i < both.length; i++) {
      var t = both[i];
      if (!t) continue;
      var tUrl = String(t.url || t.file || "");
      if (!/^https:\/\//i.test(tUrl)) continue;
      var kind = String(t.kind || "").trim().toLowerCase();
      if (kind && kind !== "captions" && kind !== "subtitles") continue;
      var cleanUrl = tUrl.split("#")[0];
      var label = String(t.label || t.title || t.language || t.lang || t.srclang || "Sub");
      var skey = cleanUrl + "\n" + label;
      if (seenSub[skey]) continue;
      seenSub[skey] = 1;
      subtitles.push({
        url: cleanUrl,
        language: _inferSubtitleLanguage(t.language || t.lang || t.srclang || "", label),
        label: label,
        format: _normalizeSubtitleFormat(t, tUrl),
        is_default: !!(t["default"] || t.isDefault || t.is_default)
      });
    }
  }
  return {
    url: url,
    transport: transport,
    audio: cat === "dub" ? "dub" : "sub",
    server_id: server ? (server.linkId + ":" + cat) : null,
    server_name: serverName || null,
    quality: "Adaptive",
    headers: [
      { name: "User-Agent", value: UA },
      { name: "Referer", value: base + "/" },
      { name: "Origin", value: base }
    ],
    subtitles: subtitles,
    expires_at_ms: null,
    refresh_token: null,
    can_refresh: false
  };
}
async function resolveServer(server, cat) {
  try {
    var serverCat = server.type === "dub" ? "dub" : (server.type === "hsub" ? "hsub" : "sub");
    var j = await _ajax("/ajax/server?get=" + encodeURIComponent(server.linkId));
    var url = j && j.result && (typeof j.result === "object" ? j.result.url : null);
    if (!url || !/^https?:\/\//i.test(url)) return null;
    if (/embed|player/i.test(url) && /\.(?:m3u8|mp4)(?:[?#]|$)/i.test(url) === false &&
        /(?:megaplay|vidtube|vidwish|vidstream|vidcloud)/i.test(url) === false) {
      // Unknown embed host: still try extraction (upstream parity) — the
      // extractor only ever returns a native file or throws.
    }
    if (/\.(?:m3u8|mp4)(?:[?#]|$)/i.test(url)) {
      var directBase = (url.match(/^(https?:\/\/[^/]+)/i) || [])[1] || SITE;
      var clean = String(url).split("#")[0];
      if (!/^https:\/\//i.test(clean)) return null;
      return {
        url: clean,
        transport: /\.m3u8(?:[?#]|$)/i.test(clean) ? "hls" : "mp4",
        audio: serverCat === "dub" ? "dub" : "sub",
        server_id: server.linkId + ":" + (serverCat === "dub" ? "dub" : "sub"),
        server_name: server.name || null,
        quality: "Adaptive",
        headers: [
          { name: "User-Agent", value: UA },
          { name: "Referer", value: SITE + "/" },
          { name: "Origin", value: directBase }
        ],
        subtitles: [],
        expires_at_ms: null,
        refresh_token: null,
        can_refresh: false
      };
    }
    var source = await extractPlayer(url, (_cutOf(url) || serverCat), server.name, server);
    // The embed's own cut wins for audio labelling (dub embed = dub file);
    // never relabel across audio tracks.
    source.audio = source.transport ? ((_cutOf(url) === "dub" || serverCat === "dub") ? "dub" : "sub") : source.audio;
    return source;
  } catch (e) {
    return null;
  }
}
async function mapperServers(token, cat) {
  if (!token) return [];
  var j = await _json(MAPPER + token, SITE + "/");
  var extra = [];
  for (var name in (j || {})) {
    var e = j[name];
    if (name === "status" || !e || typeof e !== "object") continue;
    var bucket = e[cat];
    if (bucket && bucket.url) extra.push({ type: cat, linkId: String(bucket.url), name: name });
  }
  return extra;
}
async function getStreams(episode, preferences) {
  if (!episode || !episode.id) return [];
  var prefs = preferences || {};
  var audioRaw = String(prefs.audio || "sub").toLowerCase();
  var cat = (audioRaw === "dub" || audioRaw === "en" || audioRaw === "english") ? "dub" : "sub";
  if (cat === "sub" && episode.has_sub === false) return [];
  if (cat === "dub" && episode.has_dub === false) return [];
  var servers = (await fetchServers(episode)).filter(function (s) {
    return cat === "dub" ? s.type === "dub" : s.type !== "dub";
  });
  var wanted = prefs.server_id ? String(prefs.server_id).split(":")[0] : "";
  if (wanted) {
    servers = servers.slice().sort(function (a, b) {
      return (a.linkId === wanted ? 0 : 1) - (b.linkId === wanted ? 0 : 1);
    });
  }
  servers = servers.slice(0, MAX_SERVERS_PER_AUDIO);
  var results = await Promise.all(servers.map(function (s) { return resolveServer(s, cat); }));
  var out = results.filter(Boolean).filter(function (s) { return s.audio === cat; });
  if (out.length) {
    // Dedupe identical files: mirrors of one cut collapse to one source
    // (host would dedupe anyway); first (best-ranked) server wins.
    var seen = {}, deduped = [];
    out.forEach(function (s) {
      if (!seen[s.url]) { seen[s.url] = 1; deduped.push(s); }
    });
    return deduped;
  }
  // Bounded mapper fallback only when the episode's own servers all failed.
  var parsed = parseEpisodeId(episode.id);
  var extra = (await mapperServers(parsed.token, cat)).slice(0, MAX_MAPPER_SERVERS);
  var extraResults = await Promise.all(extra.map(function (s) { return resolveServer(s, cat); }));
  return extraResults.filter(Boolean).filter(function (s) { return s.audio === cat; });
}

async function getSubtitles(stream) {
  return (stream && Array.isArray(stream.subtitles)) ? stream.subtitles : [];
}
async function initialize(context) {
  settings = (context && context.settings) || {};
  if (context && context.sdkVersion && String(context.sdkVersion).split(".")[0] !== "1") {
    throw new Error("AniKoto requires STILL SDK 1.x, got " + context.sdkVersion);
  }
  return { ok: true };
}
function getSettings() { return []; }
function dispose() {
  settings = {};
  detailCache = {};
  serverListCache = {};
}

// ---- MegaPlay AES-256-CBC decrypt (public-domain AES tables) ----------------
var _SBOX=[0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16];
var _ISBOX=[0x52,0x09,0x6a,0xd5,0x30,0x36,0xa5,0x38,0xbf,0x40,0xa3,0x9e,0x81,0xf3,0xd7,0xfb,0x7c,0xe3,0x39,0x82,0x9b,0x2f,0xff,0x87,0x34,0x8e,0x43,0x44,0xc4,0xde,0xe9,0xcb,0x54,0x7b,0x94,0x32,0xa6,0xc2,0x23,0x3d,0xee,0x4c,0x95,0x0b,0x42,0xfa,0xc3,0x4e,0x08,0x2e,0xa1,0x66,0x28,0xd9,0x24,0xb2,0x76,0x5b,0xa2,0x49,0x6d,0x8b,0xd1,0x25,0x72,0xf8,0xf6,0x64,0x86,0x68,0x98,0x16,0xd4,0xa4,0x5c,0xcc,0x5d,0x65,0xb6,0x92,0x6c,0x70,0x48,0x50,0xfd,0xed,0xb9,0xda,0x5e,0x15,0x46,0x57,0xa7,0x8d,0x9d,0x84,0x90,0xd8,0xab,0x00,0x8c,0xbc,0xd3,0x0a,0xf7,0xe4,0x58,0x05,0xb8,0xb3,0x45,0x06,0xd0,0x2c,0x1e,0x8f,0xca,0x3f,0x0f,0x02,0xc1,0xaf,0xbd,0x03,0x01,0x13,0x8a,0x6b,0x3a,0x91,0x11,0x41,0x4f,0x67,0xdc,0xea,0x97,0xf2,0xcf,0xce,0xf0,0xb4,0xe6,0x73,0x96,0xac,0x74,0x22,0xe7,0xad,0x35,0x85,0xe2,0xf9,0x37,0xe8,0x1c,0x75,0xdf,0x6e,0x47,0xf1,0x1a,0x71,0x1d,0x29,0xc5,0x89,0x6f,0xb7,0x62,0x0e,0xaa,0x18,0xbe,0x1b,0xfc,0x56,0x3e,0x4b,0xc6,0xd2,0x79,0x20,0x9a,0xdb,0xc0,0xfe,0x78,0xcd,0x5a,0xf4,0x1f,0xdd,0xa8,0x33,0x88,0x07,0xc7,0x31,0xb1,0x12,0x10,0x59,0x27,0x80,0xec,0x5f,0x60,0x51,0x7f,0xa9,0x19,0xb5,0x4a,0x0d,0x2d,0xe5,0x7a,0x9f,0x93,0xc9,0x9c,0xef,0xa0,0xe0,0x3b,0x4d,0xae,0x2a,0xf5,0xb0,0xc8,0xeb,0xbb,0x3c,0x83,0x53,0x99,0x61,0x17,0x2b,0x04,0x7e,0xba,0x77,0xd6,0x26,0xe1,0x69,0x14,0x63,0x55,0x21,0x0c,0x7d];
function _xtime(a){a<<=1;if(a&0x100)a^=0x11b;return a&0xff;}
function _gmul(a,b){var p=0;for(var i=0;i<8;i++){if(b&1)p^=a;var hi=a&0x80;a=(a<<1)&0xff;if(hi)a^=0x1b;b>>=1;}return p&0xff;}
function _keyExp(key){
  var Nk=key.length/4,Nr=Nk+6,w=[],i;
  for(i=0;i<Nk;i++)w.push([key[4*i],key[4*i+1],key[4*i+2],key[4*i+3]]);
  var rcon=1;
  for(i=Nk;i<4*(Nr+1);i++){
    var t=w[i-1].slice();
    if(i%Nk===0){t=[t[1],t[2],t[3],t[0]];t=[_SBOX[t[0]],_SBOX[t[1]],_SBOX[t[2]],_SBOX[t[3]]];t[0]^=rcon;rcon=_xtime(rcon);}
    else if(Nk>6&&i%Nk===4){t=[_SBOX[t[0]],_SBOX[t[1]],_SBOX[t[2]],_SBOX[t[3]]];}
    w.push([w[i-Nk][0]^t[0],w[i-Nk][1]^t[1],w[i-Nk][2]^t[2],w[i-Nk][3]^t[3]]);
  }
  return {w:w,Nr:Nr};
}
function _invCipher(inb,ks){
  var w=ks.w,Nr=ks.Nr,s=[[],[],[],[]],r,c,i;
  for(i=0;i<16;i++)s[i%4][(i/4)|0]=inb[i];
  function ark(round){for(c=0;c<4;c++)for(r=0;r<4;r++)s[r][c]^=w[round*4+c][r];}
  function isub(){for(r=0;r<4;r++)for(c=0;c<4;c++)s[r][c]=_ISBOX[s[r][c]];}
  function ishift(){for(r=1;r<4;r++){var row=s[r].slice();for(c=0;c<4;c++)s[r][c]=row[(c-r+4)%4];}}
  function imix(){for(c=0;c<4;c++){var a0=s[0][c],a1=s[1][c],a2=s[2][c],a3=s[3][c];
    s[0][c]=_gmul(a0,14)^_gmul(a1,11)^_gmul(a2,13)^_gmul(a3,9);
    s[1][c]=_gmul(a0,9)^_gmul(a1,14)^_gmul(a2,11)^_gmul(a3,13);
    s[2][c]=_gmul(a0,13)^_gmul(a1,9)^_gmul(a2,14)^_gmul(a3,11);
    s[3][c]=_gmul(a0,11)^_gmul(a1,13)^_gmul(a2,9)^_gmul(a3,14);}}
  ark(Nr);
  for(var round=Nr-1;round>=1;round--){ishift();isub();ark(round);imix();}
  ishift();isub();ark(0);
  var out=[];for(i=0;i<16;i++)out[i]=s[i%4][(i/4)|0];return out;
}
function _aesCbcDecrypt(ct,key,iv){
  var ks=_keyExp(key),out=[],prev=iv.slice(),off,i;
  for(off=0;off+16<=ct.length;off+=16){
    var block=ct.slice(off,off+16),dec=_invCipher(block,ks);
    for(i=0;i<16;i++)out.push(dec[i]^prev[i]);
    prev=block;
  }
  var pad=out[out.length-1];
  if(pad>0&&pad<=16)out=out.slice(0,out.length-pad);
  return out;
}
function _bytesToStr(b){var s='',i=0;while(i<b.length){var c=b[i++];if(c<0x80)s+=String.fromCharCode(c);else if(c<0xE0)s+=String.fromCharCode(((c&0x1f)<<6)|(b[i++]&0x3f));else if(c<0xF0)s+=String.fromCharCode(((c&0x0f)<<12)|((b[i++]&0x3f)<<6)|(b[i++]&0x3f));else{var cp=((c&0x07)<<18)|((b[i++]&0x3f)<<12)|((b[i++]&0x3f)<<6)|(b[i++]&0x3f);cp-=0x10000;s+=String.fromCharCode(0xD800+(cp>>10),0xDC00+(cp&0x3FF));}}return s;}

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
