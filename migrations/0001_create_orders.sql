CREATE TABLE IF NOT EXISTS orders (
  order_id TEXT PRIMARY KEY,
  placed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  customer TEXT NOT NULL,
  products TEXT NOT NULL,
  payment_method TEXT NOT NULL,
  pricing TEXT NOT NULL,
  status TEXT NOT NULL,
  call_id TEXT,
  call_status TEXT,
  demo_target TEXT,
  demo_started_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_orders_updated_at ON orders(updated_at);
