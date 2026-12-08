# Verification notes

The tests used PostgreSQL 16 in Docker Desktop, two app replicas behind NGINX, and the durable payment mock. The scarce-stock runs used seed 101 with 1,200 physical units and 1,106 sellable units.

| Check | Observed result |
| --- | --- |
| PostgreSQL and allocator tests | 19 passed. Coverage includes the last-unit races, duplicate admission, expiry, two payment timeout outcomes, stale-owner fencing, and void takeover. |
| Fresh GitHub clone | `npm ci` and the build passed. Compose started both app replicas, and all 19 tests passed against the fresh PostgreSQL instance. |
| Sustained checkout | 5,000 logical checkouts at a measured peak of 300 at both client and proxy. Each replica served 2,500 first attempts. All 500 exact replays matched. There were zero transport failures and zero `503 INVENTORY_BUSY` responses. |
| Assessment concurrency | The measured peak was 5,000 at both the client and NGINX. All 5,000 logical requests completed and 500 exact replays matched after draining 4,345 same-key retries at bounded concurrency. The run recorded 4,327 transport failures and 18 `REQUEST_RETRY` responses during the burst. |
| Sell-through on the sustained run | 1,106 sold out of 1,106 sellable. p95 logical checkout latency was about 2.12 seconds. |
| Forced-success sell-down | A shuffled 3,318-cart workload sold all 1,106 sellable units. The remaining 2,212 carts received `409 OUT_OF_STOCK`. There were zero `503 INVENTORY_BUSY` responses. |
| Abundant stock | 5,000 checkouts returned 4,011 confirmations, 251 initial unknown outcomes, and 738 declines. All orders settled with balanced payments. All 500 replays matched. |
| Production-timed crash | App-2 confirmed the target order 30.6 seconds after app-1 was killed. At 360.6 seconds the victim was still down, reserved stock was zero, and both inventory and payment checks passed. |
| Frozen allocator comparison | 20 of 60 carts split with the bounded allocator versus 60 of 60 with greedy. No cap hits at 5,000 states, including the four-node cases. |

The first crash run exposed a proxy failover issue. Retries stalled behind the dead upstream. Sharing the upstream failure state across NGINX workers and bounding connect time let retries reach the survivor. The harness still owns POST retries and sends the original key and payload.

Recreating app containers can change their addresses. The main profile resolves app service names through Docker DNS so the proxy refreshes those addresses while running. [NGINX upstream DNS resolution](https://nginx.org/en/docs/http/ngx_http_upstream_module.html#resolve)

The first exact-burst run amplified overload by retrying thousands of calls together. The passing run drained retries separately with a 300-request ceiling. Its transport failure count remains the capacity limit observed during the initial burst. The sustained run completed without those failures.

The allocator's objective prioritizes shipment count. The fixture's lower split rate came with greater total distance, which the benchmark reports alongside search latency.
