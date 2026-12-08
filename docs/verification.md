# Verification notes

The acceptance tests used PostgreSQL 16 in Docker Desktop, two app replicas behind NGINX, and the durable payment mock. The scarce-stock runs used seed 101 with 1,200 physical units and 1,106 sellable units. The full run passed with `npm run harness:all -- --seed=101 --production --exact`.

| Check | Observed result |
| --- | --- |
| PostgreSQL and allocator tests | 22 passed locally and in GitHub Actions. Coverage includes last-unit races, expiry, duplicate admission, payment and database outages, void takeover, and deliberately corrupted replay and payment records. |
| Sustained checkout | 5,000 logical checkouts at a measured peak of 300 at both client and proxy. Both replicas served traffic and all 500 exact replays matched. There were zero transport failures and zero `503 INVENTORY_BUSY` responses. |
| Assessment concurrency | Peak concurrency reached 5,000 at both the client and NGINX. All 5,000 logical checkouts completed and all 500 exact replays matched. The run recorded zero transport failures and 283 `REQUEST_RETRY` responses that recovered with the same key. p95 logical latency was about 14.8 seconds. |
| Sell-through on the sustained run | 1,106 sold out of 1,106 sellable. p95 logical checkout latency was about 1.93 seconds. |
| Forced-success sell-down | A shuffled 3,318-cart workload sold all 1,106 sellable units. The remaining 2,212 carts received `409 OUT_OF_STOCK`. There were zero `503 INVENTORY_BUSY` responses. |
| Abundant stock | 5,000 checkouts returned 4,061 immediate confirmations, 215 initial unknown outcomes, and 724 declines. Of the unknown outcomes, 92 confirmed and 123 finished with a verified void. The payment ledger reconciled and all 500 replays matched. |
| Production-timed crash | App-2 confirmed the target order 31.3 seconds after app-1 was killed. At 360.3 seconds app-1 was still down, reserved stock was zero, and both inventory and payment checks passed. |
| Frozen allocator comparison | 20 of 60 carts split with the bounded allocator versus 60 of 60 with greedy. No cap hits at 5,000 states, including the four-node cases. |

The first crash run exposed a proxy failover issue. Retries stalled behind the dead upstream. Sharing the upstream failure state across NGINX workers and bounding connect time let retries reach the survivor. The harness still owns POST retries and sends the original key and payload.

Recreating app containers can change their addresses. The main profile resolves app service names through Docker DNS so the proxy refreshes those addresses while running. [NGINX upstream DNS resolution](https://nginx.org/en/docs/http/ngx_http_upstream_module.html#resolve)

An earlier exact burst recovered 4,920 transport failures. With the larger application listener backlog, the latest exact run had zero transport failures and used explicit backpressure responses for work that needed to retry. The exact harness drains retries after the initial burst with a 300-request ceiling. Compare its latency with the separate sustained workload.

The allocator's objective prioritizes shipment count. The fixture's lower split rate came with greater total distance, which the benchmark reports alongside search latency.
