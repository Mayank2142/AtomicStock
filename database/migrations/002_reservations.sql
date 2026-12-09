CREATE TABLE reservations (
    id uuid PRIMARY KEY,
    status text NOT NULL CHECK (status IN ('HELD', 'CONFIRMING', 'CONFIRMED', 'EXPIRED', 'RELEASED')),
    expires_at timestamptz NOT NULL,
    cart jsonb NOT NULL,
    amount integer NOT NULL CHECK (amount > 0),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    allocation jsonb NOT NULL
);

CREATE INDEX reservations_due ON reservations (expires_at, id) WHERE status = 'HELD';

CREATE TABLE reservation_lines (
    reservation_id uuid NOT NULL REFERENCES reservations,
    sku_id text NOT NULL,
    node_id text NOT NULL,
    qty integer NOT NULL CHECK (qty > 0),
    PRIMARY KEY (reservation_id, sku_id, node_id),
    FOREIGN KEY (sku_id, node_id) REFERENCES stock
);

CREATE TABLE idempotency_keys (
    operation text NOT NULL,
    idempotency_key text NOT NULL,
    request_fingerprint text NOT NULL,
    status text NOT NULL DEFAULT 'IN_PROGRESS',
    response_status smallint CHECK (response_status BETWEEN 100 AND 599),
    response_body text,
    PRIMARY KEY (operation, idempotency_key),
    CHECK (
        (status = 'IN_PROGRESS' AND response_status IS NULL AND response_body IS NULL)
        OR (status = 'COMPLETED' AND response_status IS NOT NULL AND response_body IS NOT NULL)
    )
);
