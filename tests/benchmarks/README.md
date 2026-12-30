# Miruro deterministic benchmark

`npm run bench:miruro` compares the frozen v1.0.2 provider
(`miruro-v1.0.2.js`) with the current `providers/miruro.js` under the same mock
STILL bridge and simulated clock (`Date.now` is stepped by the mock fetch
latency/timeouts). No wall-clock timing or network is involved, so output is
byte-for-byte repeatable across runs.

Scenarios:

| Scenario | What it exercises |
|---|---|
| `healthy` | search + exact resolve + episodes + sub stream, all mirrors fast |
| `slow-primary` | primary mirror 4s, fallbacks 25ms: EWMA learning should avoid the slow host |
| `primary-down-fallback` | primary mirror 503: cooldown learning should stop paying for it every op |
| `all-routes-fail` | 5 servers × 3 routes all 404: retry cap bounds degraded work |
| `all-mirrors-hang` | all mirrors hang until request timeout: operation deadline and bounded failure |
| `concurrent-duplicate-search` | two identical in-flight searches: coalescing and peak concurrency |

Metrics: requests/iteration, total requests, latency median/p95 (ms), bounded
success rate, and peak in-flight concurrency. The script exits non-zero if
v1.0.3 regresses requests, median/p95 latency, peak concurrency, or success
rate against v1.0.2 in any scenario.

Current measured table is recorded in `VERIFICATION.md` (Miruro v1.0.3 section).
