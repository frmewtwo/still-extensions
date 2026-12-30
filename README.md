# STILL Official Anime Extensions

Anime-only extension repository for [STILL](https://github.com/frmewtwo/Native-Anime-Android)
extension SDK **v1.0.0** (`agy/extension-system` branch). Extensions are
self-contained ES modules running in STILL's sandboxed QuickJS-NG runtime;
all playback is native (HLS / DASH / MP4 via Media3 or libmpv). No WebView,
no iframe/embed playback — providers that can only hand back an HTML player
are not published here.

Ported from [frmewtwo/mewtwo-repo](https://github.com/frmewtwo/mewtwo-repo)
(MIT; see [NOTICE.md](NOTICE.md)) and adapted to STILL's contract:
`initialize`, `searchAnime`, `resolveAnime`, `getEpisodes`, `getStreams`
(+ `getServers` / `getSubtitles` where supported). No provider logic was
validating against a Zangetsu runtime carrying over unchanged — the fetch
bridge, URL shapes and identity rules are STILL's.

## Add this repository to STILL

1. In STILL: **Settings → Extensions → Add repository**.
2. Paste the index URL:
   `https://raw.githubusercontent.com/frmewtwo/still-extensions/main/index.json`
3. Refresh, review the two extensions, and trust/install them explicitly.
   STILL verifies each script's SHA-256 from `index.json` at install time;
   unsigned entries are accepted only because this repository does not pin
   a publisher key yet (see Security below).

## Providers

| Extension | ID | Status | Notes |
|---|---|---|---|
| Miruro | `still.miruro` | ✅ Published, live-verified | JSON API mirrors; catalogue ids **are** AniList ids (exact resolve); multiple servers; strict sub/dub; external subtitles. |
| AniKoto | `still.anikoto` | ✅ Published, fixture-verified | anikototv.to catalogue; server lists → native HLS (incl. MegaPlay AES-CBC `enc` decryption in pure JS); sub/dub; subtitles. No AniList id on site — title/season matched, never fabricated. |
| AniKage | `still.anikage` | ⏸ Ported, **not in index** | Exact-AniList-id API shape is sound, but its API did not answer from the build network and the upstream third-party proxy URL construction is unverified. See [VERIFICATION.md](VERIFICATION.md). |

Full per-provider status for **all 25** anime providers in mewtwo-repo
(shipped / held / excluded with reasons) is in [VERIFICATION.md](VERIFICATION.md).

## Repository layout

```
index.json                 STILL repository manifest (schema_version 1)
providers/
  miruro.js  anikoto.js    published extensions
  anikage.js               ported, held out of index.json
scripts/
  extensions.mjs           manifest definitions (single source of truth)
  generate-index.mjs       writes index.json + SHA-256 checksums
  validate.mjs             manifest/contract/syntax validation (CI gate)
  live-check.mjs           live provider check through a STILL-shaped bridge
tests/                     fixture + deterministic optimization tests (mock __still bridge)
  benchmarks/              frozen v1.0.2 baseline + deterministic before/after benchmark
.github/workflows/validate.yml
```

## Develop

No dependencies. Requires Node ≥ 20.

```sh
node scripts/generate-index.mjs   # regenerate index.json after editing a provider
node scripts/validate.mjs         # manifest + syntax + contract checks
npm test                          # fixture + deterministic Miruro optimization tests
npm run bench:miruro              # deterministic v1.0.2 vs current Miruro benchmark
node scripts/live-check.mjs miruro "Naruto" 20 1 sub
```

### Test Miruro 1.0.3 in STILL (branch build)

1. Run `npm run generate && npm run validate && npm test && npm run bench:miruro`
   locally and confirm Miruro `1.0.3`, checksum
   `8e992a9c0da50681f5e3ca25934d23342c98edada2664c31ae48277c842319bf`.
2. Since this work is on `perf/miruro-resolution-optimization` (not merged to
   `main`), add the branch repository index in STILL:
   `https://raw.githubusercontent.com/frmewtwo/still-extensions/perf/miruro-resolution-optimization/index.json`
   (or install a locally built repo copy). Refresh, confirm Miruro `1.0.3`,
   explicitly trust/install or update it (entries are unsigned).
3. Search “Naruto” → open AniList id 20 → episode 1; verify Sub and Dub each
   play native HLS, switch servers/quality, confirm external subtitles appear.
   Toggle network offline/slow to exercise fallback and confirm playback still
   resolves without waiting on a dead mirror.
4. Optional bridge check from a reachable network:
   `node scripts/live-check.mjs miruro "Naruto" 20 1 sub` and `... 1 dub`.

Provider rules enforced by the validator: unique ids, semver, SDK 1.0.0,
relative entry points, minimal `network_permissions.domains`, declared
capabilities must exist, no `eval`/`Function`/`require`/`process`/DOM.
When you change a provider: bump its `version` in
`scripts/extensions.mjs`, regenerate the index, and run the tests.

## Security

- Every `index.json` entry carries the SHA-256 of its entry script.
- `publisher_key_hex` is currently `null` and entries are unsigned — the
  same posture as STILL's reference example repo, so adding this repository
  still requires the user to explicitly trust it in-app.
- To enable publisher pinning later: generate an Ed25519 keypair **offline**,
  sign each canonical payload
  (`still-ext-v1\n<id>\n<version>\n<sdk>\n<entry>\n<sha256>\n`),
  publish the public key as `publisher_key_hex`, and keep the private key
  out of this repo forever. Once pinned, unsigned updates are rejected.
- No credentials, tokens or private keys are stored in this repository.

## Missing STILL SDK capabilities (for the app side)

Found while porting; details in [VERIFICATION.md](VERIFICATION.md):

1. `getServers` / `getSubtitles` are implemented by providers but the host
   manager never calls them (discovery is resolve → episodes → streams).
2. `Cookie` headers are forbidden in both `fetch()` and playback headers —
   cookie-gated providers (e.g. ANV's `shiro_watch`) cannot work.
3. Host compatibility check ignores season number; providers must
   self-police season matching (AniKoto does; Miruro via exact AniList id).
4. `fetch()` is text-only (no binary responses) — fine for shipped
   providers (AES is pure JS), worth knowing for future ports.
