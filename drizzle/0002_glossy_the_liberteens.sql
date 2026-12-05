CREATE TABLE "agents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"agent_id" integer NOT NULL,
	"agent_address" varchar(42) NOT NULL,
	"human_address" varchar(42) NOT NULL,
	"network" varchar(16) NOT NULL,
	"status" varchar(16) DEFAULT 'registered' NOT NULL,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"proof_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agents_customer_id_unique" UNIQUE("customer_id"),
	CONSTRAINT "agents_agent_id_unique" UNIQUE("agent_id"),
	CONSTRAINT "agents_agent_address_unique" UNIQUE("agent_address")
);
--> statement-breakpoint
CREATE TABLE "registration_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"self_session_token" text NOT NULL,
	"status" varchar(16) DEFAULT 'pending' NOT NULL,
	"deep_link" text,
	"scan_url" text,
	"agent_address" varchar(42),
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "registration_sessions" ADD CONSTRAINT "registration_sessions_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "registration_sessions_one_pending_per_customer" ON "registration_sessions" USING btree ("customer_id") WHERE "registration_sessions"."status" = 'pending';