-- Plan für die BWA (#1611): änderbar und löschbar, bucht nichts. Die Tabellen liegen außerhalb jedes Siegels.
CREATE TRIGGER business_plans_audit AFTER INSERT OR UPDATE OR DELETE ON business_plans
  FOR EACH ROW EXECUTE FUNCTION haben_audit();
--> statement-breakpoint
CREATE TRIGGER business_plans_no_truncate BEFORE TRUNCATE ON business_plans
  FOR EACH STATEMENT EXECUTE FUNCTION haben_reject_truncate();
--> statement-breakpoint
CREATE TRIGGER business_plan_values_audit AFTER INSERT OR UPDATE OR DELETE ON business_plan_values
  FOR EACH ROW EXECUTE FUNCTION haben_audit();
--> statement-breakpoint
CREATE TRIGGER business_plan_values_no_truncate BEFORE TRUNCATE ON business_plan_values
  FOR EACH STATEMENT EXECUTE FUNCTION haben_reject_truncate();
