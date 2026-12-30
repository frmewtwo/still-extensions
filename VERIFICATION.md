# Verification report

Date: 2026-12-27. Reference repos (read-only): `frmewtwo/Native-Anime-Android`
branch `agy/extension-system` @ `4eb9b15`; `frmewtwo/mewtwo-repo` @ `5b77183`.
SDK contract source of truth: `docs/EXTENSION_SDK.md` + `native/src/extensions/`
(`types.rs` shapes, `runtime.rs` bootstrap, `security.rs` media/domain rules,
`discovery.rs` source validation). No Android playback is claimed from JS
tests — "live-verified" means the provider, through a STILL-shaped bridge in
Node, returned contract-valid native stream URLs whose playlists fetch.

## Shipped in index.json

### still.miruro — ✅ live-verified (2026-12-27; v1.0.3 re-verified 2026-12-30)

- Fixture tests: 10/10 (`tests/miruro.test.mjs`) + 24/24 deterministic
  resilience/performance tests (`tests/miruro.optimization.test.mjs`) =
  34/34 Miruro tests. Covers exact-id resolve, mirror-id-mismatch → null,
  sub/dub merge, embed filtering, Cookie-header stripping, http-subtitle
  dropping, dub-never-substitutes-sub, healthy/slow/down/recovering
  mirrors, 429 Retry-After, host RateLimited, malformed responses, operation
  deadlines/remaining-time timeouts, retry bounds, route/option dedupe,
  in-flight dedupe and cleanup, cache TTL/eviction/scope, expired streams,
  server/provider priority, audio isolation, native filtering/header/query
  preservation, quality ordering, TTML/SSA/ASS/SRT subtitle handling,
  legacy `miruro://episode/...` ids, no-work-after-completion, init/dispose,
  bounded persisted health, and diagnostics privacy.
- Live (`scripts/live-check.mjs miruro "Naruto" 20 1 sub|dub`, re-run
  2026-12-30 on v1.0.3): search → AniList 20; resolve exact; 220 episodes
  merged (ep1 has_sub ✓ has_dub ✓); sub → `fetch1.nexabloom.top/.../master.m3u8`
  (hls, Referer scoped, 1 subtitle); dub → separate master.m3u8 (hls,
  audio=dub). Master playlist fetched independently: valid `#EXTM3U`
  multivariant.
- All three declared API hosts answered 200 from this network.

#### Miruro v1.0.3 — resolution optimization (2026-12-30)

- **Mirror health:** bounded ranking of the three declared hosts only
  (`api.hiyori.tv`, `miruro.zenos.my.id`, `www.neoanime.tv`) using latency
  EWMA (α=0.3), consecutive failures, exponential cooldown (5s → 60s cap),
  last success, Retry-After/429 respect, access-denied cooldown, and
  malformed-payload penalties. Cooldowns are persisted in
  `__still.storage` (`miruro.mirrorHealth.v1`, only the three hosts, values
  clamped, 30-minute freshness bound) so learning survives warm-context
  eviction in the current app process, not an app restart. Recovery is
  learned only from the next real operation; there are no health-check
  probes.
- **Bounded work:** operation-wide deadlines (9s lookup, 12s streams), each
  request timeout `min(8s cap, remaining - reserve for remaining mirrors)`,
  lookup HTTP cap 9, stream HTTP cap 18 (was effectively 45), fair
  per-server budget slices, route/option dedupe, and stop-on-completion.
  Requests remain bounded-sequential: STILL's SDK has no JS abort/cancel for
  an in-flight fetch, so no `Promise.race()` losers are left running.
- **Cache:** bounded LRU (64 entries); explicit read/write policies and
  per-kind TTLs (search 60s, info/episodes 300s); keys include provider
  order + quality scope; in-flight coalescing with automatic cleanup;
  failures/malformed payloads never cached; stream route payloads use
  no-store and expired stream URLs are filtered, never replayed.
- **Diagnostics:** `getDiagnostics()` returns `{last, recent}` with only
  operation name, duration, HTTP/mirror/route/server counts, cache
  hits/misses, coalesced count, host-cache hits, timeout category and
  outcome. No URLs, tokens, query strings or headers are logged; compact
  warnings are emitted only for non-trivial/failed operations.
- **Benchmarks:** `npm run bench:miruro` runs the frozen v1.0.2 provider
  (`tests/benchmarks/miruro-v1.0.2.js`) and v1.0.3 under the same mock
  STILL bridge and simulated clock (deterministic, run-to-run identical):

| Scenario | Iter | Provider | Requests/iter | Total req | Median ms | p95 ms | Success | Peak conc. |
|---|---:|---|---:|---:|---:|---:|---:|---:|
| healthy | 12 | v1.0.2 | 4 | 48 | 100 | 100 | 100% | 1 |
| healthy | 12 | v1.0.3 | 4 | 48 | 100 | 100 | 100% | 1 |
| slow-primary | 20 | v1.0.2 | 4 | 80 | 16000 | 16000 | 100% | 1 |
| slow-primary | 20 | v1.0.3 | 4 | 80 | 100 | 100 | 100% | 1 |
| primary-down-fallback | 20 | v1.0.2 | 8 | 160 | 240 | 240 | 100% | 1 |
| primary-down-fallback | 20 | v1.0.3 | 4.05 | 81 | 120 | 120 | 100% | 1 |
| all-routes-fail | 5 | v1.0.2 | 45 | 225 | 450 | 450 | 100% | 1 |
| all-routes-fail | 5 | v1.0.3 | 18 | 90 | 180 | 180 | 100% | 1 |
| all-mirrors-hang | 5 | v1.0.2 | 45 | 225 | 360000 | 360000 | 0% | 1 |
| all-mirrors-hang | 5 | v1.0.3 | 3 | 15 | 2400 | 2400 | 100% | 1 |
| concurrent-duplicate-search | 8 | v1.0.2 | 2 | 16 | 40 | 40 | 100% | 2 |
| concurrent-duplicate-search | 8 | v1.0.3 | 1 | 8 | 40 | 40 | 100% | 1 |

  Scenario notes: each workload iteration is search + exact resolve + episodes
  + sub stream unless named otherwise. `healthy` matches on requests/latency
  (no regression). `slow-primary` deposits nothing on requests (1 HTTP/op)
  but avoids a 4s mirror on 19/20 iterations. `primary-down-fallback` learns
  the 503 mirror cooldown on the first failure and cuts requests 160 → 81.
  `all-routes-fail` (5 servers, all routes 404) hits the 18-request stream cap
  vs 45. `all-mirrors-hang` measures bounded failure: v1.0.2 exceeds the
  host's 15s deadline (360s simulated, 0% success), v1.0.3 completes in 2.4s
  with 3 requests and 100% bounded-failure success. Concurrent duplicate
  searches coalesce to 1 request/peak concurrency 1 vs 2.
- **Verification run (2026-12-30):** `npm run generate` → Miruro 1.0.3
  checksum `8e992a9c0da50681f5e3ca25934d23342c98edada2664c31ae48277c842319bf`
  (AniKoto 1.0.2 unchanged, checksum
  `9fa4db79a6dbe6cf8341ab84f7c6f2f1166530327bdaad6b8d293dc7a7d00b34`);
  `npm run validate` → VALIDATION PASSED;
  `npm test` → 41 pass / 0 fail; `npm run bench:miruro` → table above,
  deterministic across repeated runs.
- **Compatibility limits:** SDK v1.0.0 is unchanged. The Rust
  `SubtitleTrack` shape has no `format` field, so the host drops the
  provider's `format` field even though it is returned (and tested);
  `validate_and_filter_sources` also dedupes playback sources by URL only,
  so same-URL variants differing only by quality/headers can be collapsed
  host-side. No per-fetch cancellation exists, so concurrency stays 1.
  Warm contexts are evicted after 120s idle (max 4), and `__still.storage`
  is process-memory (lost on app restart). Host-level conditional GET,
  in-flight GET coalescing and mapping/episode/stream caches remain in
  force; the JS cache is a small supplementary layer.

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
