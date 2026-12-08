CREATE TABLE payments (
    id uuid PRIMARY KEY,
    amount integer NOT NULL CHECK (amount > 0),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    state text NOT NULL CHECK (state IN ('EMPTY', 'CHARGED', 'DECLINED', 'NOT_CHARGED', 'VOIDED')),
    charge_result text CHECK (charge_result IN ('CHARGED', 'DECLINED', 'NOT_CHARGED', 'VOIDED'))
);

CREATE TABLE ledger (
    payment_id uuid NOT NULL REFERENCES payments,
    kind text NOT NULL CHECK (kind IN ('DEBIT', 'REFUND')),
    amount integer NOT NULL CHECK (amount > 0),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    PRIMARY KEY (payment_id, kind)
);
