CREATE TABLE IF NOT EXISTS "lark_user_oauth" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"open_id" varchar(255) NOT NULL,
	"union_id" varchar(255),
	"tenant_key" varchar(255) DEFAULT '' NOT NULL,
	"credentials" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"refresh_expires_at" timestamp with time zone NOT NULL,
	"scopes" text[] DEFAULT '{}' NOT NULL,
	"accessed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "lark_user_oauth" DROP CONSTRAINT IF EXISTS "lark_user_oauth_user_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "lark_user_oauth" ADD CONSTRAINT "lark_user_oauth_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "lark_user_oauth_user_tenant_unique" ON "lark_user_oauth" USING btree ("user_id","tenant_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lark_user_oauth_open_id_idx" ON "lark_user_oauth" USING btree ("open_id");
