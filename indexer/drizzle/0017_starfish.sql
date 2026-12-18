CREATE TABLE starfish_blocks (
  deployment text NOT NULL,
  height integer NOT NULL CHECK (height > 0),
  eth_block integer NOT NULL,
  block_hash text NOT NULL,
  tx_hash text NOT NULL,
  landing jsonb NOT NULL,
  cumulative jsonb NOT NULL,
  PRIMARY KEY (deployment, height)
);

CREATE INDEX starfish_blocks_tx ON starfish_blocks (tx_hash);

CREATE TABLE starfish_cursors (
  deployment text PRIMARY KEY,
  scanned_through integer NOT NULL,
  block_hash text NOT NULL,
  height integer NOT NULL CHECK (height >= 0),
  snapshot jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
