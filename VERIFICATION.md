# Verification report

Date: 2026-12-27. Reference repos (read-only): `frmewtwo/Native-Anime-Android`
branch `agy/extension-system` @ `4eb9b15`; `frmewtwo/mewtwo-repo` @ `5b77183`.
SDK contract source of truth: `docs/EXTENSION_SDK.md` + `native/src/extensions/`
(`types.rs` shapes, `runtime.rs` bootstrap, `security.rs` media/domain rules,
`discovery.rs` source validation). No Android playback is claimed from JS
tests — "live-verified" means the provider, through a STILL-shaped bridge in
Node, returned contract-valid native stream URLs whose playlists fetch.

## Shipped in index.json

### still.miruro — ✅ live-verified (2026-12-27, this network)

- Fixture tests: 7/7 (`tests/miruro.test.mjs`) incl. exact-id resolve,
  mirror-id-mismatch → null, sub/dub merge, embed filtering, Cookie-header
  stripping, http-subtitle dropping, dub-never-substitutes-sub.
- Live (`scripts/live-check.mjs miruro "Naruto" 20 1 sub|dub`):
  search → AniList 20; resolve exact; 220 episodes merged (ep1 has_sub ✓
  has_dub ✓); sub → `fetch1.nexabloom.top/.../master.m3u8` (hls, Referer
  scoped, 1 subtitle); dub → separate master.m3u8 (hls, audio=dub).
  Master playlist fetched independently: valid `#EXTM3U` multivariant.
- All three declared API hosts answered 200 from this network.

### still.anikoto — ⚠️ fixture-verified; live blocked by build-network egress

- Fixture tests: 6/6 (`tests/anikoto.test.mjs`) incl. plain Vidtube
  `getSources`, **real MegaPlay AES-256-CBC `enc` blob decrypting to the
  master m3u8** (generated with Node crypto from the player's public
  TRUST_AES key/IV), subtitle mapping, dub discipline, and a regression
  test that a season-2 query cannot resolve to the unmarked season-1 entry.
- Live from this sandbox: `anikototv.to` and `anikoto.cz` **time out**
  (curl 000, 12s+) while `anikotoapi.site` answers normally — the site
  scrape chain cannot be exercised from this egress. The provider code is
  the upstream-maintained chain (mewtwo-repo tests pass upstream) adapted
  mechanically; re-run `scripts/live-check.mjs anikoto "Frieren: Beyond
  Journey's End" 154587 1 sub` from any reachable network before treating
  it as live-verified. It is published because AniKoto is the flagship
  provider and the adaptation is fixture-proven; this caveat is the honest
  status. If live-check fails on a reachable network, remove it from
  `SHIPPED` and regenerate the index.
- Identity: the site exposes no AniList id. `resolveAnime` returns
  `anilist_id: null`, tier-1 exact-title (season-safe) or tier-2
  base-title + stated-season matching, else null. Host season-check gap
  (below) is therefore covered provider-side.

### still.anikage — ⏸ ported, held out of index.json

`providers/anikage.js` exists with the upstream exact-`anilistId` matching
shape from mewtwo-repo `cinestream.js:provAnikage`, held for three reasons:

1. `anikage.cc` times out from this network (like AniKoto's site hosts) —
   no live payload has ever been observed by this port.
2. Upstream builds playable URLs as
   `https://og.bakayaro.live/<m3u8|stream>/<sources[i].url>`; whether
   `sources[].url` is absolute already (making the prefix wrong) is
   unknown until a live payload is captured.
3. No episode-list endpoint exists in the upstream snippet (episode
   numbers come from AniList); `getEpisodes` can only synthesize a range
   from a numeric count field whose presence is itself unverified.

Publish procedure: from a reachable network run live-check adapted for
anikage, fix (2) from the real payload, then move it to `SHIPPED`.

## Triage of all mewtwo-repo anime providers (25)

Movie/general providers in mewtwo-repo (jellyfin, aiostreams, tmdb-stremio,
tmdb-pencari, hdhub4u, cinestream) were excluded by scope before triage
(cinestream's embedded AniKage sub-provider is the source of the held port).

| Provider | Disposition | Reason |
|---|---|---|
| miruro | **Shipped** | Live-verified (above). |
| anikoto | **Shipped** | Fixture-verified; live egress-blocked (above). |
| anikage (in cinestream) | Held | See above. |
| megaplay | Excluded (duplicate) | Same anikototv.to catalogue/backend as AniKoto. |
| animesalt, animesuge, hianime | Deferred candidates | All three are the same HiAnime-clone chain (filter → watch → ajax episodes w/ VRF token → server list → MegaPlay/Vidtube/Zoko extract). One port of this family should follow AniKoto's pattern after a live verification; shipping three clones of one unverified-from-here chain would be blind copying. |
| anv | Excluded (SDK-blocked) | Playback requires the `shiro_watch` **Cookie** on API + stream requests; STILL forbids Cookie headers in fetch and playback (see SDK gaps). Needs a scoped-cookie host API. |
| animeonsen | Excluded (credentials) | Works via OAuth using a client id/**secret** embedded in upstream source. This repo does not republish credentials. |
| animeparadise | Deferred | API (`api.animeparadise.moe`) times out from here; streams go through its own `stream…/m3u8?url=` proxy — unverified shape. Candidate after live-check. |
| zenkaii | Deferred | AniList-GraphQL + animap.id + MegaPlay/VidStream/ACDN embeds; heavy (1,253 lines upstream) and overlaps AniKoto/Miruro backends. Candidate if a distinct catalogue is wanted. |
| serenity-animekai, serenity-aniwave | Deferred | Template-pair site scrapes; not live-verified from this network. |
| anichan, rareanimes, desidubanime, animegg, kickassanime, animeav1, animeheaven, aoifansub, zoko, 2dhive, mmani, anizone | Deferred | HTML-scrape/embed-host providers. Their hosts timed out from this build egress (same class as anikototv.to) and/or their stream extraction is embed-based; none was live-verified against the STILL native contract here. Candidates in order: run `live-check.mjs` (adapted) from a reachable network, port only what returns native HLS/DASH/MP4. |
| hpack | Excluded (scope) | Adult/NSFW catalogue; this repo publishes `nsfw:false` only. |

"Deferred" is an egress statement, not a death certificate: several of
these sites answer fine from other networks (as AniKoto's do upstream).

## Tests run (2026-12-27)

```
node scripts/generate-index.mjs     # index.json: 2 extensions, sha256 written
node scripts/validate.mjs           # VALIDATION PASSED
node --test tests/miruro.test.mjs tests/anikoto.test.mjs   # 13 pass, 0 fail
node scripts/live-check.mjs miruro "Naruto" 20 1 sub       # ok (hls + subs)
node scripts/live-check.mjs miruro "Naruto" 20 1 dub       # ok (hls)
node scripts/live-check.mjs anikoto "Frieren…" 154587 1 sub # BLOCKED here (site timeout)
```

Upstream mewtwo-repo's own test suite was not modified or re-run as the
gate (its harness targets Zangetsu shapes); the AniKoto fixtures were
rebuilt against the STILL bridge instead.

## Missing / limiting STILL SDK capabilities (for the app agent)

Inspected in `refs/still-app` (`agy/extension-system`); nothing here was
worked around incompatibly.

1. **Optional methods unreachable host-side.** `manager.rs`/`discovery.rs`
   invoke only `resolveAnime → getEpisodes → getStreams` (plus
   `searchAnime` in the benchmark probe). `getServers`/`getSubtitles`
   are implemented by both shipped providers and declared, but no host
   code calls them yet — a server picker UI would need manager wiring
   (`getStreams` already honors `preferences.server_id`).
2. **No scoped cookies.** `security.rs:sanitize_headers` forbids `Cookie`
   in extension `fetch()` and in `PlaybackSource.headers`. Cookie-gated
   providers (ANV) are therefore impossible without a host API such as a
   per-extension cookie jar that never exposes values to JS.
3. **Season is not host-checked.** `discovery.rs:anime_match_is_compatible`
   checks AniList id / year / format but not `season`. Providers must
   self-police (AniKoto does; Miruro inherits it from exact AniList ids).
4. **Text-only fetch.** The bridge returns a UTF-8 body string (2 MiB cap);
   no binary response API. Shipped providers don't need one.
5. **Domain-exact networking vs rotating embed hosts.** Every fetch hop is
   checked against declared domains; embed mirrors on undeclared TLDs lose
   that server (by design). Manifests should declare known patterns only,
   as `index.json` does for AniKoto.
6. **Stream refresh unused.** Host supports `refreshStream`
   (`capabilities.refresh_stream`), but shipped providers declare it false
   and return fresh URLs per `getStreams` call; a paused-past-expiry
   playback would need re-discovery. If the host later surfaces expiry
   mid-playback, enabling refresh per provider is a small change.
7. **No in-repo publisher signing yet.** `signature: null` +
   `publisher_key_hex: null` mirrors STILL's example repo. Signing
   instructions are in README §Security; the private key must be generated
   and held by the maintainer offline — it cannot be recovered from this
   repository, so it was deliberately not generated-and-lost here.
