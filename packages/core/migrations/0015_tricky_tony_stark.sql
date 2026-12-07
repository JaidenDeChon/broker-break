CREATE TABLE `agent_run_step` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` text NOT NULL,
	`at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`job_id` text,
	`kind` text NOT NULL,
	`tool` text,
	`call_id` text,
	`summary` text NOT NULL,
	`is_error` integer DEFAULT false NOT NULL,
	`body_sealed` text,
	FOREIGN KEY (`run_id`) REFERENCES `agent_run`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `agent_run_step_run_idx` ON `agent_run_step` (`run_id`,`id`);--> statement-breakpoint
CREATE INDEX `event_entity_id_idx` ON `event` (`entity_id`);