# Verification notes

The checks used the backend fixes in [`a28ad91`](https://github.com/Mayank2142/AtomicStock/commit/a28ad9166c236bbc50e0aba2996e0cb735ed1e29), PostgreSQL 16 in Docker Desktop, two app replicas behind NGINX, and the durable payment simulator. Run the same acceptance cases with `npm run harness:all -- --seed=101 --production --exact`. Seed 101 provides 1,200 physical units and 1,106 sellable units.

A new Compose stack exposed all 50 INR-priced items with no manual seed command. Restarting it with a different seed setting preserved the original seed and an active reservation. GitHub Actions also started a fresh Compose project with seed 102 and matched all 40 smoke-test replays. [GitHub Actions run](https://github.com/Mayank2142/AtomicStock/actions/runs/48219361834)

| Check | Observed result |
| --- | --- |
| Automated tests | 42 passed locally and in GitHub Actions. New cases cover normalized and conflicting keys, simultaneous checkout of one hold, stock and price limits, transient database failures, invalid provider observations, and replay of a terminal void. |
| Storefront checkout | A Playwright run with simulated checkout responses confirmed a retry sends the same key and payload. A terminal void opened the cancelled order and cleared the pending request. |
| Sustained checkout | 5,000 logical checkouts at a measured peak of 300 at both client and NGINX. All 500 exact replays matched. No transport failures or `503 INVENTORY_BUSY` responses. Sold 1,105 of 1,106 sellable units, with p95 logical latency of 2.12 seconds. |
| Assessment concurrency | 5,500 logical checkouts reached a peak of 5,500 at both client and NGINX. All 500 exact replays matched. No transport failures or `REQUEST_RETRY` responses occurred. p95 logical latency was 10.10 seconds. |
| Forced-success sell-down | A shuffled 3,318-cart workload sold all 1,106 sellable units. The remaining 2,212 carts received `409 OUT_OF_STOCK`. There were zero `503 INVENTORY_BUSY` responses. |
| Abundant stock | 5,000 checkouts returned 4,039 immediate confirmations, 246 initial unknown outcomes, and 715 declines. Of the unknown outcomes, 124 confirmed and 122 finished with a verified void. The payment ledger reconciled and all 500 replays matched. |
| Combined burst and production-timed crash | 5,100 logical checkouts across all 50 SKUs peaked at 5,100 at both client and NGINX. App-1 exited with 2,513 requests still in flight after the target debit. App-2's confirmation was observed after 34.78 seconds. At 360.04 seconds, app-1 remained down, the abandoned hold had expired, reserved stock was zero, and the inventory and payment checks passed. The workload needed 2,588 same-key retries. All 500 sampled replays matched and created zero new orders or ledger entries. One sample needed a transport retry. |
| Frozen allocator comparison | 20 of 60 carts split with the bounded allocator versus 60 of 60 with greedy. No cap hits at 5,000 states, including the four-node cases. |

The first crash run exposed a proxy failover issue. Retries stalled behind the dead upstream. Sharing the upstream failure state across NGINX workers and bounding connect time let retries reach the survivor. The harness still owns POST retries and sends the original key and payload.

Recreating app containers can change their addresses. The main profile resolves app service names through Docker DNS so the proxy refreshes those addresses while running. [NGINX upstream DNS resolution](https://nginx.org/en/docs/http/ngx_http_upstream_module.html#resolve)

An earlier combined run stopped while warming the connections, before it attempted the replica kill. Connection warm-up now has a separate 45-second budget. Preflight traffic is excluded from the concurrency measurement. The harness offers extra checkout requests to keep the measured floor at 5,000 and drains retries with a 300-request ceiling. The sustained workload gives a separate latency measurement with fewer concurrent connections.

A subsequent run passed the six-minute stock and payment checks, then a sampled replay received a `504` with app-1 still down. Sampled replays now use the same bounded transport retry policy as the load driver and report retries separately. Each sample still has to return the original status and body, and the order and payment snapshots must match before and after the sample.

The allocator's objective prioritizes shipment count. The fixture's lower split rate came with greater total distance, which the benchmark reports alongside search latency.

## Fresh-clone panel rehearsal

The rehearsal cloned [`5488771`](https://github.com/Mayank2142/AtomicStock/commit/5488771), installed dependencies, built the checkout, and ran `npm run harness:load -- --seed=101 --exact --chaos` in an isolated Compose project. It measured 5,100 concurrent requests at the client and 5,096 at NGINX. App-1 exited with 2,480 in flight, and app-2 confirmed the interrupted order 34.49 seconds later. At 360.06 seconds, app-1 was still down, the abandoned hold had expired, reserved stock was zero, and the payment ledger balanced. All 500 replay responses matched and created no additional orders or ledger entries. [Rehearsal steps](panel-demo.md)

## Hot-SKU comparison

Each trial offered 1,000 single-unit checkouts for `SKU-01` at once. All sellable stock for the SKU sat on a single stock row. The direct baseline allowed up to 300 checkouts in parallel. The FIFO prototype sent one checkout at a time, with the same two replicas, retry policy, and forced-success payment provider. The harness alternated trial order and used a fresh database for each trial. Throughput counts HTTP-confirmed checkouts through the end of the measured burst, and p95 includes client-side queue wait.

An exploratory 2,000-request pilot stopped when a direct checkout exhausted its retry budget. The paired benchmark reports exhausted requests as unconfirmed outcomes and continues processing the rest of the burst. Every trial checks that stock and the payment ledger reconcile, and samples completed logical responses for exact replay.

| Trial | Direct confirmations/s | FIFO confirmations/s | Direct retries | FIFO retries |
| --- | ---: | ---: | ---: | ---: |
| 1 | 74.85 | 31.70 | 0 | 0 |
| 2 | 15.79 | 23.88 | 913 | 0 |
| 3 | 15.88 | 32.05 | 403 | 0 |
| Median | 15.88 | 31.70 | 403 | 0 |

FIFO improved median confirmed throughput by **99.6%** in this test. Median p95 burst latency was 43.38 seconds for direct checkout and 29.64 seconds for FIFO. Direct checkout won trial 1, so the median describes this measured burst rather than a guaranteed speedup. All six trials confirmed all 1,000 checkouts, conserved stock, reconciled the payment ledger, and matched all 500 replay samples per trial. The FIFO queue is a load-driver prototype for one hot SKU.

## P1 rubric coverage

| Criterion | Evidence |
| --- | --- |
| Architecture and design | The initial design commit preceded implementation and names the inventory and payment consistency problem. The current design documents row-level concurrency, lease fencing, durable payment outcomes, and the deployed components. [Initial design commit](https://github.com/Mayank2142/AtomicStock/commit/8145f68) |
| Correctness | The checker reconciles stock to active holds and shipments, checks replay and order relationships, and balances settled orders with the payment ledger. Both timeout outcomes, decline, last-unit races, and interrupted checkouts have explicit tests. |
| Code quality and tests | The API, inventory, replay, checkout, allocator, payment simulator, and checker are separate modules. PostgreSQL integration tests cover contention and recovery. The allocator has an independent exhaustive oracle and the W2 worked example. |
| Trade-offs and scoping | Holds earmark node-level stock. The shipment allocation transaction runs after payment. The allocator has a search cap, and a prolonged payment outage can extend a confirming hold. Hot-SKU sharding is deferred. |

The explanation endpoint is the chosen Level 3 item. It returns the selected nodes, quantities, effective safety stock, and the baseline comparison from the held plan. The checkout design treats the pre-payment plan as stock earmarking. The post-payment transaction creates the actual fulfilment allocations.
