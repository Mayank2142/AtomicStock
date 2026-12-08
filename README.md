# AtomicStock

AtomicStock is a two-replica inventory reservation and checkout service. See the [design](docs/design.md) and [measured verification](docs/verification.md).

## Start the stack

Use Docker with Compose and Node.js 22.

```sh
docker compose up --build -d --wait
docker compose exec app-1 npm run db:seed -- --seed=101
curl http://127.0.0.1:8080/readyz
```

The seed command prints the dataset checksum and its physical and sellable units. Running the same seed again preserves existing reservations and stock. Use a fresh Compose test project and database for a different seed.

## Hold stock

```sh
curl -X POST http://127.0.0.1:8080/reservations \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: demo-1' \
  -d '{"cart":{"lines":[{"skuId":"SKU-01","qty":1}],"destination":{"lat":12.97,"lon":77.59}}}'
docker compose exec app-1 npm run harness:inventory
```

A successful response includes the reservation ID and expiry. Reusing the same key and normalized cart replays that response. The expiry loop releases an unclaimed hold after five minutes.

## Check out

```sh
curl -X POST http://127.0.0.1:8080/checkout \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: checkout-1' \
  -d '{"reservationId":"<id returned by POST /reservations>"}'
```

Direct checkout accepts the same `{ "cart": ... }` payload as reservations. A stored `202 PAYMENT_UNKNOWN` includes an order ID. Follow the latest state with `GET /orders/<orderId>`. The original key continues to replay the same `202`.

For a confirmed order, `GET /orders/<orderId>/allocation-explanation` returns the held slices, their safety floors, the greedy comparison, and any search cutoff.

## Verify locally

```sh
npm ci
npm run typecheck
npm test
```

To enable the PostgreSQL integration suite, set `TEST_DATABASE_URL` to the isolated Compose database. With the default port it is `postgresql://atomicstock:atomicstock@127.0.0.1:54329/atomicstock`. The tests create and remove their own schema.

## Exercise survivor recovery

```sh
npm run build
npm run harness:crash
npm run harness:crash -- --production
```

Each run starts a separate Compose project, kills its first replica after a durable debit, and checks that the survivor confirms the order. The production-timed run also creates an abandoned five-minute hold and verifies inventory and payment invariants six minutes after the kill.

## Run the acceptance cases

```sh
npm run build
npm run harness:allocation -- --seed=101
npm run harness:load -- --seed=101 --concurrency=300
npm run harness:load -- --seed=101 --abundant
npm run harness:load -- --seed=101 --sell-down
npm run harness:all -- --seed=101 --production
npm run harness:load -- --seed=101 --exact
```

Each load run takes its own deterministic seed and writes a request journal, raw responses, and measured summary under `harness/results/`. The sustained run sends 5,000 logical checkouts through a bounded worker pool. The exact run warms client connections at NGINX before sending checkout traffic, then measures the checkout peak from both sides. The exact check exits nonzero if the measured peak falls short of 5,000.

## Known limits

The system models one fixed set of stock rows and uses one currency. Payment is a mock and replay records have no retention policy. Allocation is bounded and may return the best feasible result found so far. In a prolonged provider outage the order keeps its stock until the payment can be confirmed or safely voided. Future work includes replay retention, provider observability, and measured tuning for heavily contended SKUs.
