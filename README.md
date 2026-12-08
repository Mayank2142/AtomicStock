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

## Verify locally

```sh
npm ci
npm run typecheck
npm test
```
