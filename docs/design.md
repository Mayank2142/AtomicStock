# AtomicStock design

AtomicStock must prevent two replicas from selling the same stock while recovering checkouts whose payment may have succeeded just before the process died. PostgreSQL protects the inventory and checkout state. A separate payment ledger records the provider's truth. A checkout can resume from those two durable records without asking the customer to pay again.

## Components and stored data

```mermaid
flowchart LR
    Client --> NGINX
    NGINX --> A[App 1]
    NGINX --> B[App 2]
    A --> AppDB[(App DB)]
    B --> AppDB
    A --> Payment[Payment mock]
    B --> Payment
    Payment --> Ledger[(Payment DB)]
```

Both app replicas run an expiry loop and a checkout recovery worker. Compose migrates and seeds the catalog before serving traffic. A stock row is keyed by SKU and fulfilment node. A reservation stores its expiry, frozen price, normalized cart, and exact stock slices. An order has one reservation, one saga, one payment identity, and at most one shipment per node. The replay table has a unique operation and idempotency key, a request fingerprint, and an immutable HTTP status and serialized response body.

## Inventory and consistency

For each stock row, `available + reserved + sold = initial`. Online orders must leave `available >= LEAST(initial, safety_stock)`. When initial stock is below the configured target, the row starts with zero sellable units. PostgreSQL enforces the counters and effective floor with constraints. Each reservation uses conditional row updates in a short `READ COMMITTED` transaction. A failed row update rolls back the whole cart. All writers visit stock rows in the same order.

A reservation holds stock for five minutes. Checkout and the reaper serialize on the reservation row and check database time after locking. The reaper releases only expired `HELD` reservations. Checkout moves the hold to `CONFIRMING` and commits the saga before calling the payment mock. After payment, one transaction converts the original held slices to sold, creates shipments, and publishes a business result if the replay key is still open.

## Checkout and recovery

```mermaid
stateDiagram-v2
    [*] --> PAYMENT_PENDING
    PAYMENT_PENDING --> PAYMENT_UNKNOWN: charge outcome unclear
    PAYMENT_PENDING --> CONFIRMED: verified debit
    PAYMENT_PENDING --> PAYMENT_DECLINED: verified decline
    PAYMENT_PENDING --> VOID_PENDING: no debit or unresolved deadline
    PAYMENT_UNKNOWN --> CONFIRMED: verified debit
    PAYMENT_UNKNOWN --> PAYMENT_DECLINED: verified decline
    PAYMENT_UNKNOWN --> VOID_PENDING: no debit or unresolved deadline
    VOID_PENDING --> FAILED_VOIDED: verified void
```

| Failure | Recovery |
| --- | --- |
| A request repeats or loses the original reply | Read or wait on the same replay row. When a key is already in flight, give it up to 40 seconds from request start, including the 30-second lease and time for a recovery pass. Polling releases its pool connection between reads. A saved `202` stays identical after the order settles. |
| A replica dies after committing an order or sending a charge | The survivor claims the due saga after the lease expires. It looks up the existing payment identity and confirms only after verifying the debit. |
| The provider times out | Keep stock held while looking up the outcome. Persist `VOID_PENDING` before requesting compensation. Release stock only after a verified decline or void. |
| The provider returns an invalid observation or redirects the request | Treat the response as unresolved. A verified lookup absence must match the requested payment ID and the provider's missing-payment marker. An unexpected amount or currency cannot settle the order. |
| PostgreSQL drops an idle connection | The pool discards that client. A later request can use a remaining connection or establish a new one. |
| PostgreSQL is saturated or a statement times out | Return `503 REQUEST_RETRY` for transient database errors. Reuse the original key and payload for a write, since the transaction may have committed before the connection failed. |
| An old worker resumes after losing its lease | Its fenced transaction fails the owner, version, state, or expiry check. The request waits for the stored result. |
| Void races a delayed debit | The mock serializes both by payment identity. Void refunds an existing debit or records a tombstone that prevents a late debit. |

Provider calls stay outside application transactions. The worker claims a lease and moves the next-attempt time forward in one transaction. The final transaction locks the saga, reservation, and sorted stock rows in that order. A prolonged provider outage can extend confirming holds because releasing stock without knowing the payment outcome risks both a charge and a failed order.

## Allocation and verification

Plan at hold time. Start with a feasible nearest-node-per-line plan and search node subsets in increasing size. Prune using remaining capacity. Once smaller sizes are ruled out, use the shortest possible distance to prune more expensive subsets of the incumbent size. Prefer fewer shipments, then shorter total distance, then stable node IDs. A cutoff returns the best proven feasible plan. Persist the choice so the explanation matches the shipments. Replanning after payment, sharded counters, and stock replenishment are outside this build.

The harness compares against an independent greedy baseline and reads stock, reservation, shipment, and ledger tables directly. It tests the last-unit race, expiry, exact replay, and survivor recovery after a real kill following a durable debit. The scarce-stock and abundant-stock scenarios measure contention and exercise payment outcomes independently of stock availability.

The storefront uses the same inventory APIs as the harness. Firebase email and Google sign-in and Google Maps are optional browser integrations. The core demo can run locally through guest checkout and a default delivery destination. Account-scoped order authorization belongs to a production deployment.
