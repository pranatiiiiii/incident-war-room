ALTER TABLE "postmortems" ADD COLUMN "draft" jsonb;--> statement-breakpoint
ALTER TABLE "postmortems" ADD COLUMN "stats" jsonb;--> statement-breakpoint
ALTER TABLE "postmortems" ADD COLUMN "model" varchar(100);--> statement-breakpoint
ALTER TABLE "postmortems" ADD COLUMN "generated_by" uuid;--> statement-breakpoint
ALTER TABLE "postmortems" ADD CONSTRAINT "postmortems_generated_by_users_id_fk" FOREIGN KEY ("generated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;