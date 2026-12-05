ALTER TABLE "agents" ADD COLUMN "key_type" varchar(16) DEFAULT 'secp256k1' NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "agent_key" varchar(64);--> statement-breakpoint
ALTER TABLE "registration_sessions" ADD COLUMN "agent_pubkey" varchar(64);