CREATE TABLE starfish_events (
  deployment text NOT NULL,
  eth_block integer NOT NULL,
  block_hash text NOT NULL,
  tx_hash text NOT NULL,
  log_index integer NOT NULL CHECK (log_index >= 0),
  event_name text NOT NULL,
  contract text NOT NULL,
  block_time integer NOT NULL,
  args jsonb NOT NULL,
  PRIMARY KEY (deployment, tx_hash, log_index)
);

CREATE INDEX starfish_events_page ON starfish_events (deployment, eth_block DESC, log_index DESC);

CREATE INDEX starfish_events_kind ON starfish_events (deployment, event_name, eth_block DESC, log_index DESC);

CREATE INDEX starfish_events_tx ON starfish_events (tx_hash);

CREATE INDEX starfish_events_deposit ON starfish_events (deployment, (args->>'depositKey'), eth_block DESC, log_index DESC) WHERE event_name IN ('Deposited','Reclaimed');

CREATE INDEX starfish_events_publications ON starfish_events USING gin ((args->'deposits') jsonb_path_ops) WHERE event_name='Published';

CREATE TABLE starfish_snapshots (
  deployment text NOT NULL,
  eth_block integer NOT NULL,
  block_hash text NOT NULL,
  block_time integer NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY (deployment, eth_block)
);

CREATE INDEX starfish_snapshots_time ON starfish_snapshots (deployment, block_time DESC);
