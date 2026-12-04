-- Appends can only extend reviewed coverage. A rewind or replacement can
-- invalidate a prefix that a running readiness publisher already checked.
CREATE TABLE protocol_coverage_generation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  generation bigint NOT NULL DEFAULT 0
);
--> statement-breakpoint
INSERT INTO protocol_coverage_generation DEFAULT VALUES;
--> statement-breakpoint
CREATE FUNCTION invalidate_protocol_coverage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'TRUNCATE' THEN
    IF NOT EXISTS (SELECT FROM replaced LIMIT 1) THEN RETURN NULL; END IF;
  END IF;
  UPDATE protocol_coverage_generation SET generation=generation+1;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER coverage_deleted AFTER DELETE ON protocol_scan_windows
REFERENCING OLD TABLE AS replaced FOR EACH STATEMENT EXECUTE FUNCTION invalidate_protocol_coverage();
--> statement-breakpoint
CREATE TRIGGER coverage_replaced AFTER UPDATE ON protocol_scan_windows
REFERENCING OLD TABLE AS replaced FOR EACH STATEMENT EXECUTE FUNCTION invalidate_protocol_coverage();
--> statement-breakpoint
CREATE TRIGGER coverage_truncated AFTER TRUNCATE ON protocol_scan_windows
FOR EACH STATEMENT EXECUTE FUNCTION invalidate_protocol_coverage();
