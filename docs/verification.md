# Verification notes

The acceptance tests used PostgreSQL 16 in Docker Desktop, two app replicas behind NGINX, and the durable payment mock. The scarce-stock runs used seed 101 with 1,200 physical units and 1,106 sellable units. Run the acceptance cases together with `npm run harness:all -- --seed=101 --production --exact`.

| Check | Observed result |
| --- | --- |
| PostgreSQL and allocator tests | 24 passed locally. Coverage includes last-unit races, the worked expiry, safety-stock, and W2 examples, duplicate admission, payment and database outages, void takeover, and deliberately corrupted replay and payment records. |
| Sustained checkout | 5,000 logical checkouts at a measured peak of 300 at both client and proxy. Both replicas served traffic and all 500 exact replays matched. There were zero transport failures and zero `503 INVENTORY_BUSY` responses. |
| Assessment concurrency | With the default payment mix, 5,500 logical checkouts reached a peak of 5,500 at the client and 5,370 at NGINX. All 500 exact replays matched. The run recovered 1,439 transport timeouts and 973 `REQUEST_RETRY` responses using 2,412 same-key retries. p95 logical latency was about 20.6 seconds. |
| Sell-through on the sustained run | 1,106 sold out of 1,106 sellable. p95 logical checkout latency was about 1.93 seconds. |
| Forced-success sell-down | A shuffled 3,318-cart workload sold all 1,106 sellable units. The remaining 2,212 carts received `409 OUT_OF_STOCK`. There were zero `503 INVENTORY_BUSY` responses. |
| Abundant stock | 5,000 checkouts returned 4,061 immediate confirmations, 215 initial unknown outcomes, and 724 declines. Of the unknown outcomes, 92 confirmed and 123 finished with a verified void. The payment ledger reconciled and all 500 replays matched. |
| Production-timed crash | App-2 confirmed the target order 31.3 seconds after app-1 was killed. At 360.3 seconds app-1 was still down, reserved stock was zero, and both inventory and payment checks passed. |
| Combined burst and production-timed crash | 5,100 distinct checkouts across all 50 SKUs reached a peak of 5,100 at the client and 5,098 at NGINX. App-1 exited with 2,510 requests still in flight after the target debit. App-2's confirmation was observed after 44.3 seconds. At 360.2 seconds, app-1 remained down, the abandoned hold had expired, reserved stock was zero, and the inventory and payment checks passed. All 500 exact replays matched and created zero new orders or ledger entries. |
| Frozen allocator comparison | 20 of 60 carts split with the bounded allocator versus 60 of 60 with greedy. No cap hits at 5,000 states, including the four-node cases. |

The first crash run exposed a proxy failover issue. Retries stalled behind the dead upstream. Sharing the upstream failure state across NGINX workers and bounding connect time let retries reach the survivor. The harness still owns POST retries and sends the original key and payload.

Recreating app containers can change their addresses. The main profile resolves app service names through Docker DNS so the proxy refreshes those addresses while running. [NGINX upstream DNS resolution](https://nginx.org/en/docs/http/ngx_http_upstream_module.html#resolve)

An earlier 5,000-checkout run measured 5,000 concurrent requests at both client and proxy with zero transport failures and 283 backpressure responses. Some later bursts had early responses before the last request reached NGINX. The harness now offers extra requests while retaining the measured 5,000-concurrent floor. It drains same-key retries after the initial burst with a 300-request ceiling. Compare its latency with the separate sustained workload.

The allocator's objective prioritizes shipment count. The fixture's lower split rate came with greater total distance, which the benchmark reports alongside search latency.

## P1 rubric coverage

| Criterion | Evidence |
| --- | --- |
| Architecture and design | The initial design commit preceded implementation and names the inventory and payment consistency problem. The current design documents row-level concurrency, lease fencing, durable payment outcomes, and the deployed components. [Initial design commit](https://github.com/Mayank2142/AtomicStock/commit/8145f68) |
| Correctness | The checker reconciles stock to active holds and shipments, checks replay and order relationships, and balances settled orders with the payment ledger. Both timeout outcomes, decline, last-unit races, and interrupted checkouts have explicit tests. |
| Code quality and tests | The API, inventory, replay, checkout, allocator, payment simulator, and checker are separate modules. PostgreSQL integration tests cover contention and recovery. The allocator has an independent exhaustive oracle and the W2 worked example. |
| Trade-offs and scoping | Holds earmark node-level stock. The shipment allocation transaction runs after payment. The allocator has a search cap, and a prolonged payment outage can extend a confirming hold. Hot-SKU sharding is deferred. |

The explanation endpoint is the chosen Level 3 item. It returns the selected nodes, quantities, effective safety stock, and the baseline comparison from the held plan. The checkout design treats the pre-payment plan as stock earmarking. The post-payment transaction creates the actual fulfilment allocations.
