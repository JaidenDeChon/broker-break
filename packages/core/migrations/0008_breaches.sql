CREATE TABLE `breach` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`person_id` text NOT NULL,
	`identifier_id` text NOT NULL,
	`name` text NOT NULL,
	`title` text NOT NULL,
	`domain` text,
	`breach_date` text,
	`data_classes` text DEFAULT '[]' NOT NULL,
	`first_seen` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`person_id`) REFERENCES `person`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`identifier_id`) REFERENCES `identifier`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `breach_identifier_name_idx` ON `breach` (`identifier_id`,`name`);