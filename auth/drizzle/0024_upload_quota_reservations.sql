CREATE TABLE "upload_quota_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"namespace_id" uuid NOT NULL,
	"repository_id" uuid NOT NULL,
	"upload_id" text NOT NULL,
	"reserved_bytes" bigint NOT NULL,
	"committed_bytes" bigint,
	"state" text NOT NULL,
	"intent_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "upload_quota_reservations" ADD CONSTRAINT "upload_quota_reservations_namespace_id_namespaces_id_fk" FOREIGN KEY ("namespace_id") REFERENCES "namespaces"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "upload_quota_reservations" ADD CONSTRAINT "upload_quota_reservations_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "upload_quota_reservations_repo_upload" ON "upload_quota_reservations" USING btree ("repository_id","upload_id");
--> statement-breakpoint
CREATE INDEX "upload_quota_reservations_ns_reserved_idx" ON "upload_quota_reservations" USING btree ("namespace_id") WHERE "state" = 'reserved';
--> statement-breakpoint
CREATE INDEX "upload_quota_reservations_ns_committed_idx" ON "upload_quota_reservations" USING btree ("namespace_id") WHERE "state" = 'committed';
--> statement-breakpoint
CREATE INDEX "upload_quota_reservations_expires_reserved_idx" ON "upload_quota_reservations" USING btree ("expires_at") WHERE "state" = 'reserved';
