-- removal_request was never written before this migration (phase 2 had no opt-outs), so it is rebuilt empty.
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_removal_request` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`broker_slug` text NOT NULL,
	`listing_id` text,
	`method` text NOT NULL,
	`agent` text NOT NULL,
	`issued_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`finished_at` text,
	`result` text,
	`submitted_at` text,
	`confirmation_ref` text,
	`evidence_path` text,
	`legal_basis` text DEFAULT 'voluntary' NOT NULL,
	`due_by` text,
	`outcome` text,
	`outcome_at` text,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`broker_slug`) REFERENCES `broker`(`slug`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`listing_id`) REFERENCES `listing`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
DROP TABLE `removal_request`;--> statement-breakpoint
ALTER TABLE `__new_removal_request` RENAME TO `removal_request`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `request_person_broker_idx` ON `removal_request` (`person_id`,`broker_slug`);--> statement-breakpoint
CREATE INDEX `request_listing_idx` ON `removal_request` (`listing_id`);--> statement-breakpoint
ALTER TABLE `person` ADD `id_document_path` text;--> statement-breakpoint
ALTER TABLE `scan` ADD `purpose` text DEFAULT 'sweep' NOT NULL;--> statement-breakpoint
ALTER TABLE `task` ADD `broker_slug` text REFERENCES broker(slug);--> statement-breakpoint
ALTER TABLE `task` ADD `request_id` text REFERENCES removal_request(id);--> statement-breakpoint
ALTER TABLE `task` ADD `decision` text;