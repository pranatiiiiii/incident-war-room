-- The timeline is an audit trail: events can be added but never edited.
-- Deletes are only allowed when they cascade from deleting the whole incident.
CREATE OR REPLACE FUNCTION timeline_events_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'timeline_events is append-only: updates are not allowed';
  END IF;
  IF TG_OP = 'DELETE' AND EXISTS (SELECT 1 FROM incidents WHERE id = OLD.incident_id) THEN
    RAISE EXCEPTION 'timeline_events is append-only: delete the incident instead';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER timeline_events_append_only
BEFORE UPDATE OR DELETE ON timeline_events
FOR EACH ROW EXECUTE FUNCTION timeline_events_append_only();
