CREATE TABLE "kleinunternehmer_changes" (
	"id" bigint PRIMARY KEY NOT NULL,
	"effective_date" date NOT NULL,
	"kleinunternehmer" boolean NOT NULL,
	"explicit_date" boolean NOT NULL,
	"source" text DEFAULT 'setting' NOT NULL,
	CONSTRAINT "kleinunternehmer_changes_date" CHECK (isfinite("kleinunternehmer_changes"."effective_date") and "kleinunternehmer_changes"."effective_date" >= '0001-01-01'),
	CONSTRAINT "kleinunternehmer_changes_source" CHECK ("kleinunternehmer_changes"."source" = 'setting' or ("kleinunternehmer_changes"."source" in ('used_default', 'reset') and not "kleinunternehmer_changes"."kleinunternehmer" and not "kleinunternehmer_changes"."explicit_date")),
	CONSTRAINT "kleinunternehmer_changes_explicit" CHECK (not "kleinunternehmer_changes"."kleinunternehmer" or not "kleinunternehmer_changes"."explicit_date")
);
--> statement-breakpoint
ALTER TABLE "kleinunternehmer_changes" ADD CONSTRAINT "kleinunternehmer_changes_id_audit_log_seq_fk" FOREIGN KEY ("id") REFERENCES "public"."audit_log"("seq") ON DELETE no action ON UPDATE no action;