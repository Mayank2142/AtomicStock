# Verification notes

The sustained, exact concurrency, sell-down, and abundant-stock checks used a fresh checkout of [`4976c31`](https://github.com/Mayank2142/AtomicStock/commit/4976c316885a5122913c4b45c204057f1e69e4bf). The crash check used the same runtime with the replay verification update in [`da76770`](https://github.com/Mayank2142/AtomicStock/commit/da76770). Both used PostgreSQL 16 in Docker Desktop, two app replicas behind NGINX, and the durable payment simulator. Run the same acceptance cases with `npm run harness:all -- --seed=101 --production --exact`. Seed 101 provides 1,200 physical units and 1,106 sellable units.

A new Compose stack exposed all 50 INR-priced items with no manual seed command. Restarting it with a different seed setting preserved the original seed and an active reservation. GitHub Actions also started a fresh Compose project with seed 102 and matched all 40 smoke-test replays. [GitHub Actions run](https://github.com/Mayank2142/AtomicStock/actions/runs/48216169165)

| Check | Observed result |
| --- | --- |
| Automated tests | 33 passed in GitHub Actions. Coverage includes the worked expiry, safety-stock, and W2 examples, slow duplicate checkout past eight seconds, payment and database outages, void takeover, and deliberately corrupted records. |
| Sustained checkout | 5,000 logical checkouts at a measured peak of 300 at both client and NGINX. All 500 exact replays matched. No transport failures or `503 INVENTORY_BUSY` responses. Sold 1,106 of 1,106 sellable units, with p95 logical latency of 2.71 seconds. |
| Assessment concurrency | 5,500 logical checkouts reached a peak of 5,500 at both client and NGINX. All 500 exact replays matched. There were 2,589 transport timeouts and 441 `REQUEST_RETRY` responses, which completed with 3,030 same-key retries. p95 logical latency was 22.92 seconds. |
| Forced-success sell-down | A shuffled 3,318-cart workload sold all 1,106 sellable units. The remaining 2,212 carts received `409 OUT_OF_STOCK`. There were zero `503 INVENTORY_BUSY` responses. |
| Abundant stock | 5,000 checkouts returned 3,986 immediate confirmations, 252 initial unknown outcomes, and 762 declines. Of the unknown outcomes, 128 confirmed and 124 finished with a verified void. The payment ledger reconciled and all 500 replays matched. |
| Combined burst and production-timed crash | 5,100 logical checkouts across all 50 SKUs peaked at 5,100 at both client and NGINX. App-1 exited with 2,509 requests still in flight after the target debit. App-2's confirmation was observed after 41.99 seconds. At 360.05 seconds, app-1 remained down, the abandoned hold had expired, reserved stock was zero, and the inventory and payment checks passed. The workload needed 3,729 same-key retries. All 500 sampled replays matched on the first attempt and created zero new orders or ledger entries. |
| Frozen allocator comparison | 20 of 60 carts split with the bounded allocator versus 60 of 60 with greedy. No cap hits at 5,000 states, including the four-node cases. |

The first crash run exposed a proxy failover issue. Retries stalled behind the dead upstream. Sharing the upstream failure state across NGINX workers and bounding connect time let retries reach the survivor. The harness still owns POST retries and sends the original key and payload.

Recreating app containers can change their addresses. The main profile resolves app service names through Docker DNS so the proxy refreshes those addresses while running. [NGINX upstream DNS resolution](https://nginx.org/en/docs/http/ngx_http_upstream_module.html#resolve)

An earlier combined run stopped while warming the connections, before it attempted the replica kill. Connection warm-up now has a separate 45-second budget. Preflight traffic is excluded from the concurrency measurement. The harness offers extra checkout requests to keep the measured floor at 5,000 and drains retries with a 300-request ceiling. The sustained workload gives a separate latency measurement with fewer concurrent connections.

A subsequent run passed the six-minute stock and payment checks, then a sampled replay received a `504` with app-1 still down. Sampled replays now use the same bounded transport retry policy as the load driver and report retries separately. Each sample still has to return the original status and body, and the order and payment snapshots must match before and after the sample.

The allocator's objective prioritizes shipment count. The fixture's lower split rate came with greater total distance, which the benchmark reports alongside search latency.

## P1 rubric coverage

| Criterion | Evidence |
| --- | --- |
| Architecture and design | The initial design commit preceded implementation and names the inventory and payment consistency problem. The current design documents row-level concurrency, lease fencing, durable payment outcomes, and the deployed components. [Initial design commit](https://github.com/Mayank2142/AtomicStock/commit/8145f68) |
| Correctness | The checker reconciles stock to active holds and shipments, checks replay and order relationships, and balances settled orders with the payment ledger. Both timeout outcomes, decline, last-unit races, and interrupted checkouts have explicit tests. |
| Code quality and tests | The API, inventory, replay, checkout, allocator, payment simulator, and checker are separate modules. PostgreSQL integration tests cover contention and recovery. The allocator has an independent exhaustive oracle and the W2 worked example. |
| Trade-offs and scoping | Holds earmark node-level stock. The shipment allocation transaction runs after payment. The allocator has a search cap, and a prolonged payment outage can extend a confirming hold. Hot-SKU sharding is deferred. |

The explanation endpoint is the chosen Level 3 item. It returns the selected nodes, quantities, effective safety stock, and the baseline comparison from the held plan. The checkout design treats the pre-payment plan as stock earmarking. The post-payment transaction creates the actual fulfilment allocations.
