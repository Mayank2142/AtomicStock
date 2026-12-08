# Verification notes

The tests used PostgreSQL 16 in Docker Desktop, two app replicas behind NGINX, and the durable payment mock. The scarce-stock runs used seed 101 with 1,200 physical units and 1,106 sellable units.

| Check | Observed result |
| --- | --- |
| PostgreSQL and allocator tests | 19 passed. Coverage includes the last-unit races, duplicate admission, expiry, two payment timeout outcomes, stale-owner fencing, and void takeover. |
| Sustained checkout | 5,000 logical checkouts at a measured peak of 300 at both client and proxy. Each replica served 2,500 first attempts. All 500 exact replays matched. There were zero transport failures and zero `503 INVENTORY_BUSY` responses. |
| Sell-through on the sustained run | 1,106 sold out of 1,106 sellable. p95 logical checkout latency was about 2.12 seconds. |
| Production-timed crash | App-2 confirmed the target order 30.6 seconds after app-1 was killed. At 360.6 seconds the victim was still down, reserved stock was zero, and both inventory and payment checks passed. |
| Frozen allocator comparison | 20 of 60 carts split with the bounded allocator versus 60 of 60 with greedy. No cap hits at 5,000 states, including the four-node cases. |

The first crash run exposed a proxy failover issue. Retries stalled behind the dead upstream. Sharing the upstream failure state across NGINX workers and bounding connect time let retries reach the survivor. The harness still owns POST retries and sends the original key and payload.

The allocator's objective prioritizes shipment count. The fixture's lower split rate came with greater total distance, which the benchmark reports alongside search latency.
