-- Checkpoint address lookup work in the same transaction as the confirmed envelope.
CREATE TABLE address_enrichment_jobs (
  network text NOT NULL,
  txid text NOT NULL,
  block_hash text NOT NULL,
  block_height integer NOT NULL,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (network, txid)
);

CREATE INDEX address_enrichment_due ON address_enrichment_jobs(network, next_attempt_at, block_height);
