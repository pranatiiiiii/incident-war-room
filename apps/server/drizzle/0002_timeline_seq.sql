DROP INDEX "timeline_incident_time_idx";--> statement-breakpoint
ALTER TABLE "timeline_events" ADD COLUMN "seq" bigserial NOT NULL;--> statement-breakpoint
CREATE INDEX "timeline_incident_seq_idx" ON "timeline_events" USING btree ("incident_id","seq");