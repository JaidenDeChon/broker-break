ALTER TABLE `task` ADD `run_id` text;--> statement-breakpoint
ALTER TABLE `task` ADD `job_id` text;--> statement-breakpoint
ALTER TABLE `task` ADD `retry_soon` integer DEFAULT false NOT NULL;