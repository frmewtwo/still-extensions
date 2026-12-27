# Notices

This repository's own code (manifest tooling, tests, Miruro/AniKage ports)
is MIT-licensed (see LICENSE).

## mewtwo-repo (MIT)

`providers/anikoto.js` and `providers/miruro.js` are adapted from
[frmewtwo/mewtwo-repo](https://github.com/frmewtwo/mewtwo-repo) (MIT,
Copyright (c) 2026 TMDB + Stremio for Zangetsu contributors):

- AniKoto: upstream file header states it was adapted from the official
  Zangetsu provider ([Spyou/zangetsu-providers](https://github.com/Spyou/zangetsu-providers)).
  The AES S-box/inverse S-box tables are the published AES constants
  (FIPS-197), used by the upstream pure-JS MegaPlay `enc` decryptor.
- Miruro: adapted from mewtwo-repo `providers/miruro.js` (headers, mirror
  list, provider order, watch/stream/sources path strategy).
- AniKage (held, unpublished): adapted from the `provAnikage` function in
  mewtwo-repo `providers/cinestream.js`.

Adaptations to STILL SDK v1.0.0 (module contract, `__still.fetch` response
shape, native-only stream filtering, bounded fallbacks, season discipline)
are new code in this repository. Upstream provider tests were used as
fixture references, not copied as a suite.

No video is hosted by this repository. Provider names/trademarks belong to
their respective owners; streams are resolved at runtime from third-party
services by the extensions, subject to those services' terms.
