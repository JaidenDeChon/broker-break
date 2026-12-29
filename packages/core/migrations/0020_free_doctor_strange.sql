CREATE TABLE `privacy_case` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`broker_slug` text NOT NULL,
	`request_id` text,
	`ref` text NOT NULL,
	`state` text DEFAULT 'waiting' NOT NULL,
	`outcome` text,
	`to_address` text,
	`form_url` text,
	`their_ref_sealed` text,
	`also_for` text DEFAULT '[]' NOT NULL,
	`sent` text DEFAULT '[]' NOT NULL,
	`opened_at` text NOT NULL,
	`next_at` text,
	`closed_at` text,
	`complaint_at` text,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`broker_slug`) REFERENCES `broker`(`slug`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`request_id`) REFERENCES `removal_request`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `case_person_broker_idx` ON `privacy_case` (`person_id`,`broker_slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `case_ref_idx` ON `privacy_case` (`ref`);--> statement-breakpoint
CREATE INDEX `case_next_idx` ON `privacy_case` (`next_at`);--> statement-breakpoint
ALTER TABLE `mail_message` ADD `answers_ours` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `mail_message` ADD `meaning` text;--> statement-breakpoint
ALTER TABLE `mail_message` ADD `reading_sealed` text;--> statement-breakpoint
ALTER TABLE `mail_message` ADD `action` text;