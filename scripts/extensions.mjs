// Single source of truth for published (SHIPPED) and held extensions.
// generate-index.mjs reads SHIPPED; validate.mjs checks both lists.
// Keep network_permissions minimal: only hosts the extension fetch()es.
// (Playback CDN urls returned in PlaybackSource are NOT fetched by the
// extension and are not gated by network_permissions in STILL.)
export const REPO = {
  schema_version: 1,
  id: "still.official",
  name: "STILL Official Anime Extensions",
  description: "Official anime-only extensions for STILL (SDK v1.0.0). Native HLS/DASH/MP4 playback only; no WebView or embed playback.",
  author: "frmewtwo"
};

export const SHIPPED = [
  {
    schema_version: 1,
    id: "still.miruro",
    name: "Miruro",
    description: "Anime via Miruro JSON API mirrors (AniList-id exact matching, multiple servers, sub/dub, external subtitles).",
    author: "frmewtwo (adapted from mewtwo-repo, MIT)",
    version: "1.0.3",
    sdk_version: "1.0.0",
    entry_point: "providers/miruro.js",
    icon: null,
    language: "en",
    capabilities: {
      search: true, resolve_anime: true, episodes: true, streams: true,
      servers: true, subtitles: true, refresh_stream: false, settings: true
    },
    network_permissions: {
      domains: ["api.hiyori.tv", "miruro.zenos.my.id", "www.neoanime.tv"],
      allow_http_loopback_for_tests: false
    },
    publisher_id: "still.official",
    settings: [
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
    ],
    nsfw: false
  },
  {
    schema_version: 1,
    id: "still.anikoto",
    name: "AniKoto",
    description: "Anime via AniKoto (anikototv.to) catalogue: sub/dub server lists resolved to native HLS with external subtitles. AniList identity is title/season matched (site exposes no AniList id).",
    author: "frmewtwo (adapted from mewtwo-repo providers/anikoto.js, MIT)",
    version: "1.0.4",
    sdk_version: "1.0.0",
    entry_point: "providers/anikoto.js",
    icon: null,
    language: "en",
    capabilities: {
      search: true, resolve_anime: true, episodes: true, streams: true,
      servers: true, subtitles: true, refresh_stream: false, settings: false
    },
    network_permissions: {
      // Embed hosts rotate mirrors/TLDs; only known-good patterns are
      // declared. An undeclared embed host simply loses that one server.
      domains: [
        "anikototv.to", "anikototv.bz", "anikoto.cz", "anikotoapi.site",
        "mapper.nekostream.site",
        "megaplay.buzz", "*.megaplay.buzz",
        "vidtube.site", "*.vidtube.site",
        "vidwish.site", "*.vidwish.site"
      ],
      allow_http_loopback_for_tests: false
    },
    publisher_id: "still.official",
    settings: [],
    nsfw: false
  }
];

// Ported but NOT in index.json until live-verified (see VERIFICATION.md).
export const HELD = [
  {
    id: "still.anikage",
    entry_point: "providers/anikage.js",
    reason: "Live API unreachable from build network (timeout); upstream proxy-URL construction (og.bakayaro.live) unverified; no episode-list endpoint known."
  }
];
