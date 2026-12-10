CREATE TABLE `mail_message` (
	`id` text PRIMARY KEY NOT NULL,
	`person_id` text NOT NULL,
	`broker_slug` text NOT NULL,
	`request_id` text,
	`direction` text NOT NULL,
	`at` text NOT NULL,
	`message_hash` text NOT NULL,
	`message_id_sealed` text NOT NULL,
	`from_sealed` text NOT NULL,
	`to_sealed` text NOT NULL,
	`subject_sealed` text NOT NULL,
	`body_sealed` text NOT NULL,
	`signed` integer DEFAULT false NOT NULL,
	`read_at` text,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`broker_slug`) REFERENCES `broker`(`slug`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`request_id`) REFERENCES `removal_request`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mail_person_hash_idx` ON `mail_message` (`person_id`,`message_hash`);--> statement-breakpoint
CREATE INDEX `mail_thread_idx` ON `mail_message` (`person_id`,`broker_slug`,`at`);