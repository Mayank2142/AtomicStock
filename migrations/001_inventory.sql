CREATE TABLE skus (
    sku_id text PRIMARY KEY,
    unit_price integer NOT NULL CHECK (unit_price > 0)
);

CREATE TABLE fulfilment_nodes (
    node_id text PRIMARY KEY,
    latitude double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
    longitude double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180)
);

CREATE TABLE stock (
    sku_id text NOT NULL REFERENCES skus,
    node_id text NOT NULL REFERENCES fulfilment_nodes,
    initial integer NOT NULL CHECK (initial >= 0),
    safety_stock integer NOT NULL CHECK (safety_stock >= 0),
    available integer NOT NULL,
    reserved integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
    sold integer NOT NULL DEFAULT 0 CHECK (sold >= 0),
    PRIMARY KEY (sku_id, node_id),
    CHECK (available >= LEAST(initial, safety_stock)),
    CHECK (available::bigint + reserved + sold = initial)
);

CREATE TABLE seed_manifest (
    singleton boolean PRIMARY KEY CHECK (singleton),
    seed bigint NOT NULL,
    checksum text NOT NULL
);
