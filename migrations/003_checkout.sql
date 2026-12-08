CREATE TABLE orders (
    id uuid PRIMARY KEY,
    reservation_id uuid NOT NULL UNIQUE REFERENCES reservations,
    idempotency_key text NOT NULL UNIQUE,
    status text NOT NULL CHECK (status IN (
        'PAYMENT_PENDING', 'PAYMENT_UNKNOWN', 'VOID_PENDING', 'CONFIRMED', 'PAYMENT_DECLINED', 'FAILED_VOIDED'
    )),
    lease_owner text,
    lease_version integer NOT NULL DEFAULT 1,
    lease_expires_at timestamptz,
    next_attempt_at timestamptz,
    reconcile_by timestamptz NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    settled_by text
);

CREATE INDEX orders_due ON orders (next_attempt_at, id)
    WHERE status IN ('PAYMENT_PENDING', 'PAYMENT_UNKNOWN', 'VOID_PENDING');

CREATE TABLE shipments (
    order_id uuid NOT NULL REFERENCES orders,
    node_id text NOT NULL REFERENCES fulfilment_nodes,
    PRIMARY KEY (order_id, node_id)
);

CREATE TABLE shipment_lines (
    order_id uuid NOT NULL,
    node_id text NOT NULL,
    sku_id text NOT NULL,
    qty integer NOT NULL CHECK (qty > 0),
    PRIMARY KEY (order_id, node_id, sku_id),
    FOREIGN KEY (sku_id, node_id) REFERENCES stock,
    FOREIGN KEY (order_id, node_id) REFERENCES shipments
);
