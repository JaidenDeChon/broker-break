CREATE TABLE `email_confirmation` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`link_sealed` text NOT NULL,
	`email_hash` text NOT NULL,
	`found_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`issued_at` text,
	`agent` text,
	`finished_at` text,
	`result` text,
	FOREIGN KEY (`request_id`) REFERENCES `removal_request`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `confirmation_request_idx` ON `email_confirmation` (`request_id`);--> statement-breakpoint
ALTER TABLE `message` ADD `external_id` text;