CREATE TABLE "business_plan_values" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plan_id" uuid NOT NULL,
	"cost_type" text NOT NULL,
	"source" text NOT NULL,
	"source_id" uuid,
	"label" text DEFAULT '' NOT NULL,
	"base_amounts" bigint[],
	"amounts" jsonb NOT NULL,
	"excluded_reason" text,
	CONSTRAINT "business_plan_values_origin" UNIQUE NULLS NOT DISTINCT("plan_id","cost_type","source","source_id")
);
--> statement-breakpoint
CREATE TABLE "business_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"fiscal_year" integer NOT NULL,
	"period_from" date NOT NULL,
	"period_to" date NOT NULL,
	"basis_from" date NOT NULL,
	"basis_to" date NOT NULL,
	"distribution" text DEFAULT 'saisonal' NOT NULL,
	"adjustment" integer DEFAULT 0 NOT NULL,
	"adjustments" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "business_plans_period" CHECK ("business_plans"."period_from" <= "business_plans"."period_to" and "business_plans"."basis_from" <= "business_plans"."basis_to"),
	CONSTRAINT "business_plans_adjustment" CHECK ("business_plans"."adjustment" >= -10000)
);
--> statement-breakpoint
ALTER TABLE "business_plan_values" ADD CONSTRAINT "business_plan_values_plan_id_business_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."business_plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "business_plans_fiscal_year" ON "business_plans" USING btree ("fiscal_year");