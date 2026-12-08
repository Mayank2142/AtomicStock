# AtomicStock

AtomicStock is a two-replica inventory reservation and checkout service. The [design](docs/design.md) describes its stock and payment guarantees.

## Start the stack

Use Docker with Compose and Node.js 22.

```sh
docker compose up --build -d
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

## Verify locally

```sh
npm ci
npm run typecheck
npm test
```

To enable the PostgreSQL integration suite, set `TEST_DATABASE_URL` to the isolated Compose database. With the default port it is `postgresql://atomicstock:atomicstock@127.0.0.1:54329/atomicstock`. The tests create and remove their own schema.
