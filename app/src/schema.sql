-- Applied at startup under an advisory lock (idempotent).

CREATE TABLE IF NOT EXISTS nodes (
  id        text PRIMARY KEY,
  name      text NOT NULL,
  kind      text NOT NULL CHECK (kind IN ('warehouse','store')),
  x_km      double precision NOT NULL,
  y_km      double precision NOT NULL
);

CREATE TABLE IF NOT EXISTS skus (
  sku          text PRIMARY KEY,
  name         text NOT NULL,
  price_minor  bigint NOT NULL CHECK (price_minor >= 0)
);

-- One row per (sku, node). available = initial - reserved - sold, so
-- sold + reserved + available = initial holds by construction. The CHECK makes
-- oversell and use of safety stock impossible even if application code is wrong.
CREATE TABLE IF NOT EXISTS stock (
  sku       text NOT NULL REFERENCES skus(sku),
  node_id   text NOT NULL REFERENCES nodes(id),
  initial   int  NOT NULL CHECK (initial >= 0),
  safety    int  NOT NULL DEFAULT 0 CHECK (safety >= 0),
  reserved  int  NOT NULL DEFAULT 0,
  sold      int  NOT NULL DEFAULT 0,
  PRIMARY KEY (sku, node_id),
  CONSTRAINT stock_no_oversell CHECK (reserved >= 0 AND sold >= 0 AND reserved + sold <= initial - safety)
);

CREATE TABLE IF NOT EXISTS reservations (
  id          uuid PRIMARY KEY,
  status      text NOT NULL CHECK (status IN ('HELD','CHECKOUT','CONSUMED','RELEASED','EXPIRED')),
  dest_x      double precision NOT NULL,
  dest_y      double precision NOT NULL,
  amount_minor bigint NOT NULL,
  plan        jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  closed_at   timestamptz
);
CREATE INDEX IF NOT EXISTS reservations_expiry ON reservations (expires_at) WHERE status = 'HELD';

CREATE TABLE IF NOT EXISTS reservation_lines (
  reservation_id uuid NOT NULL REFERENCES reservations(id),
  sku      text NOT NULL,
  node_id  text NOT NULL,
  qty      int  NOT NULL CHECK (qty > 0),
  PRIMARY KEY (reservation_id, sku, node_id)
);

CREATE TABLE IF NOT EXISTS orders (
  id             uuid PRIMARY KEY,
  reservation_id uuid NOT NULL UNIQUE REFERENCES reservations(id),
  idem_key       text NOT NULL UNIQUE,
  state          text NOT NULL,
  amount_minor   bigint NOT NULL,
  lease_owner    text,
  lease_until    timestamptz NOT NULL DEFAULT now(),
  attempts       int NOT NULL DEFAULT 0,
  history        jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
-- fencing token, new on every claim (added after the first release, hence ALTER)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS lease_token uuid;
CREATE INDEX IF NOT EXISTS orders_open ON orders (lease_until)
  WHERE state IN ('RESERVATION_CONFIRMED','PAYMENT_PENDING','PAYMENT_UNKNOWN','PAID');

CREATE TABLE IF NOT EXISTS allocations (
  order_id uuid NOT NULL REFERENCES orders(id),
  sku      text NOT NULL,
  node_id  text NOT NULL,
  qty      int  NOT NULL CHECK (qty > 0),
  PRIMARY KEY (order_id, sku, node_id)
);

CREATE TABLE IF NOT EXISTS idempotency (
  key           text NOT NULL,
  route         text NOT NULL,
  request_hash  text NOT NULL,
  state         text NOT NULL CHECK (state IN ('IN_PROGRESS','DONE')),
  status_code   int,
  body          text,          -- exact JSON text, so replays are byte-identical
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (route, key)
);
