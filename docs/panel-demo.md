# AtomicStock live demo

## Run from a fresh clone

Use an authorized GitHub account, Node.js, and Docker Compose. The rehearsal creates a separate Compose project with a new database and temporary ports. It removes that project's containers and volumes when it finishes and leaves the storefront stack running.

```bash
git clone https://github.com/Mayank2142/AtomicStock.git
cd AtomicStock
npm ci
npm run build
npm run harness:load -- --seed=101 --exact --chaos
```

The driver sends 5,100 checkouts across 50 SKUs and verifies that the client and NGINX each observe at least 5,000 simultaneously. It kills app-1 with `SIGKILL` during the burst, after a targeted checkout has a durable debit and before it creates shipments. Watch for `replica_killed_during_burst` and `survivor_confirmed`. The final report follows the real six-minute checkpoint, the stock and payment checks, and 500 byte-for-byte replays. The report and attempt logs live under `harness/results/`.

The rehearsal on `5488771` reached 5,100 requests in flight at the client and 5,096 at NGINX. The survivor confirmed the targeted paid order after 34.49 seconds. At 360.06 seconds, the killed replica remained down, the abandoned hold had expired, reserved stock was zero, and the payment ledger reconciled. All 500 replay responses matched.

## Explain the design in plain language

| Panel question | How the implementation works |
| --- | --- |
| How do two replicas avoid overselling? | Both replicas ask PostgreSQL to move units from available to reserved. The stock update succeeds only when enough units remain above the safety floor. If a cart needs several rows, the update either holds them all in one transaction or rolls back. A stable row-lock order keeps carts from locking shared stock in opposing orders. |
| What happens when checkout loses the payment reply? | The order ID doubles as the payment ID. An unknown reply leaves the stock reserved. The recovery worker looks up that same payment. A verified charge confirms the held order. A verified decline releases the hold. When lookup calls for compensation, the worker records its decision before requesting a void and releases the hold only after the provider verifies the void. |
| Why do you choose fulfilment nodes before payment? | The hold reserves specific units at specific nodes. This gives a paid order a feasible plan to fulfil even if rival carts arrive during payment. The allocator first minimizes the number of shipments, then the combined distance. It starts with a feasible greedy plan and returns the best plan found if the search reaches its state cap. |
| What stops the worker that lost its lease? | The recovery worker changes the lease version when it takes ownership. The old worker's version can no longer commit a stock change. The provider uses the same payment ID for retries. |

Show these choices in [the design](design.md) and [the verification results](verification.md), then explain the main trade-off aloud. A prolonged provider outage can keep stock reserved while the charge or void is still unresolved.
