ALTER TABLE "invitations" DROP CONSTRAINT "invitations_role";--> statement-breakpoint
ALTER TABLE "sso_roles" DROP CONSTRAINT "sso_roles_role";--> statement-breakpoint
ALTER TABLE "user" DROP CONSTRAINT "user_role";--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_role" CHECK ("invitations"."role" in ('steuerberatung', 'vertrieb'));--> statement-breakpoint
ALTER TABLE "sso_roles" ADD CONSTRAINT "sso_roles_role" CHECK ("sso_roles"."role" in ('inhaber', 'steuerberatung', 'vertrieb'));--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_role" CHECK ("user"."role" in ('inhaber', 'steuerberatung', 'vertrieb'));