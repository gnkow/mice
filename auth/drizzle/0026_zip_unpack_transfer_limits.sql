ALTER TABLE "upload_transfer_limits" ADD COLUMN "zip_max_uncompressed_bytes" bigint DEFAULT 2147483648 NOT NULL;--> statement-breakpoint
ALTER TABLE "upload_transfer_limits" ADD COLUMN "zip_max_ratio" integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "upload_transfer_limits" ADD COLUMN "zip_max_entries" integer DEFAULT 10000 NOT NULL;--> statement-breakpoint
ALTER TABLE "upload_transfer_limits" ADD COLUMN "zip_max_depth" integer DEFAULT 32 NOT NULL;--> statement-breakpoint
ALTER TABLE "upload_transfer_limits" ALTER COLUMN "zip_max_uncompressed_bytes" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "upload_transfer_limits" ALTER COLUMN "zip_max_ratio" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "upload_transfer_limits" ALTER COLUMN "zip_max_entries" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "upload_transfer_limits" ALTER COLUMN "zip_max_depth" DROP DEFAULT;
