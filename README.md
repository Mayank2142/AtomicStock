# AtomicStock

AtomicStock is a fashion storefront backed by a two-replica inventory and checkout engine. It holds stock across warehouses and stores, recovers interrupted payments, and explains why each order ships from its chosen locations.

![AtomicStock storefront with the Everyday Edit campaign and product previews](docs/screenshots/storefront.webp)

## Why build AtomicStock?

During a flash sale, multiple shoppers can compete for the same last unit while one checkout rides through a payment timeout. The retailer still needs accurate stock, a clear answer for each order, and as few shipments as possible. AtomicStock makes those guarantees visible through a shopping bag, a reservation timer, and order tracking. The harness tests the same engine with scarce stock, duplicate requests, and the abrupt loss of one app replica.

## Quick start

Use Docker with Compose v2. Node.js 22.12 or later in the 22 LTS line and npm are needed on the host if you run the tests or benchmark harness. Clone the private repository with your GitHub account, then run one Compose command to migrate the databases and seed the catalog.

```bash
git clone https://github.com/Mayank2142/AtomicStock.git
cd AtomicStock
docker compose up --build -d --wait
```

Open the [AtomicStock storefront](http://127.0.0.1:8080/). Add a product, hold the bag for five minutes, and check out. **Track order** shows payment status, allocated shipments, and fulfilment distance. The payment simulator targets a 15% decline rate and a 5% unknown-outcome timeout rate. For a deterministic confirmation demo, use the `docker/payment-success.compose.yaml` overlay shown in the API walkthrough below.

The default seed creates **5 warehouses, 200 stores, 50 SKUs, and 1,200 physical units** with **1,106 sellable** after safety stock. The seed service runs before either replica starts and preserves live stock and orders on restarts. Set `ATOMICSTOCK_SEED` before starting a new Compose project for a different dataset.

`GET /readyz` checks service readiness and `GET /catalog` lists the seeded stock. The API and database bind to loopback on ports 8080 and 54329. Set `ATOMICSTOCK_HTTP_PORT` and `ATOMICSTOCK_DB_PORT` to override them. `docker compose down` stops services and keeps their data. For a disposable stack, `docker compose down --volumes` also removes its databases.

## Architecture

```mermaid
flowchart LR
    Browser["Retail storefront"] -->|"Same-origin HTML, assets and API"| Proxy["NGINX · :8080"]
    Client["API client or test harness"] --> Proxy
    Browser -.-> Firebase["Firebase Authentication (optional)"]
    Browser -.-> Maps["Google Maps (optional)"]
    subgraph Runtime["Docker Compose"]
        Proxy --> App1["Fastify replica 1 · API and workers"]
        Proxy --> App2["Fastify replica 2 · API and workers"]
        Init["Migrate → Seed"] --> Stock
        App1 --> Stock[("PostgreSQL · stock, holds, orders and replays")]
        App2 --> Stock
        App1 --> Pay["Internal payment simulator"]
        App2 --> Pay
        Pay --> Ledger[("PostgreSQL · separate payment ledger")]
    end
```

Both replicas serve the same routes and run a reservation reaper and checkout recovery worker. Short PostgreSQL transactions serialize competing writes on affected stock rows. Payment calls happen outside those transactions. The simulator keeps a separate ledger on the same PostgreSQL server so the harness can reconcile it independently. NGINX discovers the replicas through Docker DNS and leaves write retries to the client.

### Tech stack

| Layer | Technology | Responsibility |
| --- | --- | --- |
| Storefront | HTML, CSS, browser JavaScript, WebP | Responsive catalog, product motion, shopping bag, reservations, and order tracking |
| Runtime | Node.js 22, TypeScript, Fastify 5 | HTTP API, allocation, and background workers |
| Persistence | PostgreSQL 16 with `pg` | Stock, reservations, saga state, response replay, and a separate payment ledger |
| Routing and deployment | NGINX, Docker Compose | Load balancing, migrations, and an isolated local stack |
| Optional storefront services | Firebase Authentication, Google Maps JavaScript API | Google and email sign-in, map pins, and address search when configured |
| Verification | Vitest, GitHub Actions, TypeScript harness | Real-PostgreSQL integration tests, allocation oracle, load generation, and crash recovery |

See [docs/design.md](docs/design.md) for the data model, saga diagram, and transaction boundaries. The [live demo guide](docs/panel-demo.md) shows how to rehearse the replica kill from a fresh clone and explain the design choices.

### Storefront

The storefront groups the 50 seeded SKUs into 12 photographed fashion styles. Shoppers choose a clothing, waist, or UK shoe size in the product preview. Each size uses its own live SKU, price, and stock, and stays visible in the bag and order details. Search, filter, and sort the live catalog in rupees. The campaign's moving product cards open the same previews and bag actions as the collection. A three-scene lookbook has playback controls. Small screens get a swipeable product row, and the site respects reduced-motion preferences and keyboard navigation.

![AtomicStock catalog with product photos, category filters and Indian rupee prices](docs/screenshots/catalog.webp)

The bag keeps its items, delivery pin, hold, and last checkout in browser session storage. Use **Deliver to → Change** to choose a destination. The shop starts with a Bengaluru demo destination and sends the selected coordinates when it creates a new hold or checkout. Unresolved writes preserve the request key and body for a safe retry. When a checkout returns an order ID, the storefront polls that order and uses its latest payment and shipment state.

#### Google Maps delivery

On the first load of a shopping session, the storefront asks for browser location permission if a delivery point has yet to be set. A visitor can dismiss the prompt or choose a pin manually. Geolocation requires HTTPS or a trusted loopback origin. The delivery dialog can open Google Maps to review a pin and accept copied coordinates or a full Google Maps pin link. Configure a website-restricted `GOOGLE_MAPS_BROWSER_KEY` and a JavaScript map ID as `GOOGLE_MAPS_MAP_ID` in the local `.env` to enable the interactive map. Enable Maps JavaScript API and Geocoding API in the associated Google Cloud project for map pin selection and address search. Recreate the Compose services after changing configuration.

See [Maps JavaScript API setup](https://developers.google.com/maps/documentation/javascript/get-api-key) and [Maps URLs](https://developers.google.com/maps/documentation/urls/get-started).

If device location times out in an embedded preview, open the storefront in a desktop browser with location access enabled, or use **Choose on a map** to save a delivery pin. The storefront retries a timed-out or unavailable position lookup before showing the map fallback.

#### Firebase accounts

Create a Firebase web app and enable the Google and Email/Password providers in Firebase Authentication. Add the storefront host to Firebase's authorized domains for the Google sign-in popup and email actions. Configure the public web app values in the local `.env` and recreate Compose.

```dotenv
FIREBASE_AUTH_EMULATOR=0
FIREBASE_WEB_API_KEY=
FIREBASE_AUTH_DOMAIN=
FIREBASE_PROJECT_ID=
FIREBASE_WEB_APP_ID=
```

The account dialog supports Google sign-in, email/password sign-up and sign-in, email verification, and password reset. Firebase manages the storefront account session. Keep admin credentials and service account keys outside storefront configuration. The local storefront accepts guest checkout and order lookup by order ID for the inventory harness.

To try the account flows locally, run `firebase emulators:start --only auth --project demo-atomicstock` with the Firebase CLI and start Compose with `FIREBASE_AUTH_EMULATOR=1`. The emulator uses a test Google account chooser and prints verification and password-reset links in its terminal.

See [Firebase Google sign-in](https://firebase.google.com/docs/auth/web/google-signin), [Firebase email authentication](https://firebase.google.com/docs/auth/web/password-auth), and the [Authentication emulator](https://firebase.google.com/docs/emulator-suite/connect_auth).

## Novelty and design decisions

1. **Holds become the fulfilment plan.** The allocator picks exact SKU and node quantities at reservation time. Verified payment turns those same held quantities into shipments in one transaction. This avoids reallocating stock after a customer has paid.
2. **Inventory rules live in the database.** Every row satisfies `available + reserved + sold = initial`. Conditional writes preserve `available >= LEAST(initial, safety_stock)`. Transactions lock affected stock in a consistent SKU and node order. The reaper uses database time and `FOR UPDATE SKIP LOCKED` to release expired holds safely across replicas.
3. **A payment timeout preserves the order and its stock.** The worker reconciles the existing payment ID under a versioned lease. If compensation is needed, it persists `VOID_PENDING` before contacting the provider. The provider either refunds a recorded debit once or writes a tombstone that blocks a delayed debit. A stale worker cannot confirm an order after the void decision.
4. **Replays preserve the first HTTP result.** The key is scoped to the operation and fingerprinted against a normalized request. The first completed status and body are stored atomically. Returning the serialized `TEXT` body preserves the original response bytes. A later order-state change is visible through the order endpoint.
5. **Allocation is bounded and explainable.** The search prefers fewer shipments, then less total distance, then ascending node IDs. A greedy incumbent always supplies a feasible fallback. Capacity and distance lower bounds prune the search. On the 5,000-state cap, the explanation records the cutoff and the best plan found without claiming optimality.

### Checkout and recovery

The service commits `PAYMENT_PENDING` and its stock hold before making the payment call. Provider calls happen outside the inventory transaction. A verified charge moves reserved stock to sold, creates shipments, and confirms the order atomically. A verified decline releases the stock.

| Checkout state | What happens to stock |
| --- | --- |
| `PAYMENT_PENDING` | The stock stays held while the request owner charges or a successor looks up the payment. |
| `PAYMENT_UNKNOWN` | The stock stays held while the worker reconciles the provider outcome. |
| `VOID_PENDING` | The stock stays held until void is verified. Only compensation can finish this order. |
| `CONFIRMED` | The exact held units are sold. Confirmed shipments are available. |
| `PAYMENT_DECLINED`, `FAILED_VOIDED` | The hold is released. No shipments are created. |

An unclaimed reservation expires after five minutes. A reservation in checkout belongs to the saga and stays held until the payment outcome is safe. The default worker settings are a 30-second lease, a 2-second provider timeout, and a 120-second reconciliation budget before attempting safe compensation for an unresolved payment.

## API

Both write routes require a distinct `Idempotency-Key` per logical operation. Keys contain 1–128 letters, digits, dots, underscores, colons, or hyphens. A cart supports up to 50 input lines, 500 units per SKU after merging, and 2,000 units total. Quantities must be positive integers. Duplicate SKU lines are merged before hashing and allocation. The server prices new holds and checkouts in INR and freezes the amount in integer paise. Totals above 2,147,483,647 paise return `422 AMOUNT_LIMIT` before stock is held. Existing reservations and orders retain their original amount and currency.

| Route | Request or result |
| --- | --- |
| `GET /catalog` | Returns the catalog currency, SKU prices in paise, and sellable quantities. |
| `POST /reservations` | `{ "cart": { "lines": [...], "destination": { "lat": 12.97, "lon": 77.59 } } }` returns a hold with `reservationId`, `expiresAt`, `amount`, and `currency`. |
| `POST /checkout` | Accepts either `{ "reservationId": "…" }` or the same `{ "cart": … }` payload for direct checkout. |
| `GET /orders/<orderId>` | Returns current payment state, amount, currency, settling replica, and shipments. |
| `GET /orders/<orderId>/allocation-explanation` | For a confirmed order, returns selected nodes, held slices, safety floors, total distance, the greedy comparison, and the search cutoff if any. |
| `GET /healthz`, `GET /readyz` | Return replica identity. Readiness also checks the database and migration state. |

### Reserve and check out

The examples use a POSIX shell, such as Git Bash on Windows. Change the example keys when creating a new reservation or attempting a new checkout.

```bash
BASE=http://127.0.0.1:8080
CART='{"cart":{"lines":[{"skuId":"SKU-01","qty":1}],"destination":{"lat":12.97,"lon":77.59}}}'

curl -i "$BASE/reservations" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-reserve-1' \
  --data "$CART"
```

Use the returned `reservationId` in checkout. When trying the direct-checkout route, send `"$CART"` as the body and use a new checkout key.

```bash
RESERVATION_ID='<reservationId from the previous response>'
curl -i "$BASE/checkout" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: demo-checkout-1' \
  --data "{\"reservationId\":\"$RESERVATION_ID\"}"
```

When checkout returns an order ID, read the current state and, after confirmation, the allocation evidence.

```bash
ORDER_ID='<orderId from checkout>'
curl -fsS "$BASE/orders/$ORDER_ID"
curl -fsS "$BASE/orders/$ORDER_ID/allocation-explanation"
```

The payment mock produces successes, declines, and timeouts. For a deterministic success demo, start the stack with `docker compose -f compose.yaml -f docker/payment-success.compose.yaml up --build -d --wait` and use a new checkout key.

### Responses and retries

| Response | Client behavior |
| --- | --- |
| `201 HELD` or `201 CONFIRMED` | Use the returned reservation or order ID. |
| `202 PAYMENT_UNKNOWN` | Poll the order endpoint. Replaying the original POST keeps returning the same `202` and body. |
| `402 PAYMENT_DECLINED` or `503 FAILED_VOIDED` | The order failed and its stock was released. A new checkout needs a new key. |
| `409 OUT_OF_STOCK`, `RESERVATION_EXPIRED`, or `RESERVATION_UNAVAILABLE` | Start a new attempt when stock or a new reservation is available. |
| `503 INVENTORY_BUSY` | The contention budget was exhausted. Use a new key for a new attempt. |
| `503 REQUEST_RETRY` or a transport failure | Retry the same request with the same key and body. A busy admission can wait up to eight seconds. Once an in-flight key is detected, the server allows up to 40 seconds for its result, including normal lease recovery. |
| `422 IDEMPOTENCY_CONFLICT` | The key is already bound to a different normalized request. |

Invalid input returns `400` or `422` depending on the validation failure. A missing order returns `404`. An existing order without a finalized allocation returns `409 ALLOCATION_UNAVAILABLE` on the explanation route.

## Tests and acceptance

Install dependencies and build from the repository root.

```bash
npm ci
npm run typecheck
npm run build
npm test
```

With the Compose database running, set `TEST_DATABASE_URL` to run the PostgreSQL integration tests as well. Each suite creates and removes its own schema.

```bash
TEST_DATABASE_URL=postgresql://atomicstock:atomicstock@127.0.0.1:54329/atomicstock npm test
```

In PowerShell, use `$env:TEST_DATABASE_URL = 'postgresql://atomicstock:atomicstock@127.0.0.1:54329/atomicstock'` and run `npm.cmd test`. [GitHub Actions](https://github.com/Mayank2142/AtomicStock/actions) runs the build, PostgreSQL tests, allocator benchmark, and a small separately seeded Compose run. The manual workflow can also run the full acceptance suite.

| Check | Command after `npm run build` |
| --- | --- |
| Inspect the running stack's stock and order consistency | `docker compose exec -T app-1 npm run harness:inventory` |
| Compare allocation against independent greedy | `npm run harness:allocation -- --seed=101` |
| Smoke-test requests before a larger run | `npm run harness:load -- --seed=101 --count=250 --concurrency=50` |
| Complete 5,000 logical checkouts at bounded concurrency | `npm run harness:load -- --seed=101 --concurrency=300` |
| Exercise payment outcomes with sufficient inventory | `npm run harness:load -- --seed=101 --abundant` |
| Sell all available units without violating safety floors | `npm run harness:load -- --seed=101 --sell-down` |
| Compare direct checkout and a FIFO queue for one hot SKU | `npm run harness:hot-sku -- --seed=101 --count=1000 --concurrency=300` |
| Kill one replica after a durable debit | `npm run harness:crash -- --seed=101` |
| Verify zero reserved units at six minutes with the first replica still down | `npm run harness:crash -- --seed=101 --production` |
| Measure a 5,000-concurrent burst at both client and proxy | `npm run harness:load -- --seed=101 --exact` |
| Kill app-1 after a debit during a 5,000-concurrent burst and verify the six-minute checkpoint | `npm run harness:load -- --seed=101 --exact --chaos` |
| Run all acceptance cases, including the exact burst with and without a replica kill | `npm run harness:all -- --seed=101 --production --exact` |

Every load or crash run creates its own Compose project, uses temporary host ports, then removes its containers and data. The checker reads inventory, order, shipment, and replay data in a consistent PostgreSQL snapshot. After settlement it reconciles order amounts with the independent payment ledger. Load runs write the original requests, final response bodies, per-attempt outcomes, and a summary to `harness/results/<run>/`. The replay check retries gateway failures with the same key and payload, reports those retry attempts separately, and compares the returned status and body with the original.

The exact runs offer more than 5,000 checkouts so early replies leave headroom for the required measured peak of at least 5,000. The combined run offers 5,100 with forced-success payments to target a checkout paused after a durable debit. It records active burst requests when app-1 exits. The separate exact run offers 5,500 with the normal payment outcome mix.

The hot-SKU benchmark puts all sellable units of one SKU on one stock row and offers an identical burst to both variants. The baseline sends requests directly with bounded parallelism. The benchmark's FIFO queue lets one checkout for that SKU run at a time through the same NGINX and two replicas. It compares three paired runs using median confirmed checkouts per second and p95 burst latency, including queue wait. The report counts checkouts that run out of retries separately. Both variants check stock, the payment ledger, and replay of completed responses. The queue is a benchmark prototype in the load driver.

To include the payment ledger when checking a settled local run, supply its database connection to the checker.

```bash
docker compose exec -T \
  -e PAYMENT_DATABASE_URL=postgresql://atomicstock:atomicstock@db:5432/atomicstock_payment \
  app-1 npm run harness:inventory
```

### Measured results

| Check | Result for seed 101 |
| --- | --- |
| Tests | 42 passed. Coverage includes reservation expiry, safety floors, duplicate requests, price and stock limits, malformed payment replies, and saga recovery. |
| Sustained checkout | 5,000 logical checkouts at a peak of 300 in flight. 500 byte-identical replays, zero transport failures, and 2.12 seconds p95 latency. |
| Exact concurrency | Both the client and NGINX measured 5,500 concurrent checkouts. All logical requests completed and all 500 replays matched. |
| Sell-through | All 1,106 sellable units sold in the forced-success scenario. |
| Abundant stock | 5,000 checkouts exercised successful, declined, and unknown payments. All 246 unknown payments resolved to confirmation or verified compensation. |
| Allocator | 20 split carts out of 60 versus 60 out of 60 for independent greedy. |
| Fresh-clone burst and crash | NGINX measured 5,096 concurrent checkouts. App-1 exited with 2,480 still in flight. App-2 confirmed the interrupted paid order after about 34 seconds. At six minutes, reserved stock was zero and the ledger balanced. All 500 replays matched. |
| Hot-SKU queue prototype | Three paired 1,000-checkout trials measured median throughput of 31.70 confirmed checkouts/s with FIFO and 15.88 with direct checkout. Direct checkout was faster in one trial. All six trials passed stock, ledger, and replay checks. |

See [docs/verification.md](docs/verification.md) for run details. The burst verifies recovery under overload. Use the sustained run to judge normal throughput and latency.

## Repository layout

| Path | Contents |
| --- | --- |
| `backend/` | Public API, inventory, checkout, allocation, and workers |
| `database/` | Application and payment migrations, and PostgreSQL initialization |
| `harness/` | Fixture generator, payment mock, load tests, crash tests, and independent checker |
| `docker/` and `compose.yaml` | Container orchestration, proxy routing, and test profiles |
| `test/` | Unit and PostgreSQL-backed integration tests |
| `frontend/` | Storefront HTML, styles, browser modules, and product imagery |
| `docs/` | Design, measured verification, and storefront screenshots |

## Scope and limits

AtomicStock is a local engineering project with fixed stock, INR pricing, and a mock payment provider. A sustained provider outage can prolong a checkout hold because the service waits for verified payment or compensation before releasing it. The search cap can return the best feasible plan found so far, and fewer shipments can increase total distance. Replay records have no retention job. Firebase sign-in manages the storefront session, while the demo inventory APIs accept guests and order lookups by ID.

### What I would build next

1. Add server-side order ownership and inventory API authorization before exposing the service publicly.
2. Measure a concentrated hot-SKU workload, then compare a per-SKU queue or sharded counters against the current row-lock design.
3. Add replay retention, replenishment, and operational alerts for long payment reconciliation or persistent allocator cutoffs.
