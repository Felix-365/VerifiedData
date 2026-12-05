CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid,
	"agent_id" uuid,
	"self_agent_id" integer,
	"agent_address" varchar(42),
	"payer_address" varchar(42),
	"metric_query_id" integer NOT NULL,
	"amount_units" bigint,
	"asset_address" varchar(42),
	"network" varchar(64),
	"payment_signature_hash" varchar(64) NOT NULL,
	"tx_hash" varchar(66),
	"status" varchar(24) DEFAULT 'pending' NOT NULL,
	"claim_token" uuid DEFAULT gen_random_uuid() NOT NULL,
	"response_status" smallint,
	"response_body" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid,
	"agent_id" uuid,
	"self_agent_id" integer,
	"agent_address" varchar(42),
	"payment_id" uuid,
	"metric_query_id" integer NOT NULL,
	"access_type" varchar(8) NOT NULL,
	"http_status" smallint NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone NOT NULL,
	"duration_ms" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_logs" ADD CONSTRAINT "usage_logs_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_logs" ADD CONSTRAINT "usage_logs_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_logs" ADD CONSTRAINT "usage_logs_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payments_signature_hash_unique" ON "payments" USING btree ("payment_signature_hash");--> statement-breakpoint
CREATE INDEX "payments_customer_created" ON "payments" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "payments_agent" ON "payments" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "usage_logs_customer_created" ON "usage_logs" USING btree ("customer_id","requested_at");--> statement-breakpoint
CREATE INDEX "usage_logs_payment" ON "usage_logs" USING btree ("payment_id");