CREATE TABLE `agent_run` (
	`id` text PRIMARY KEY NOT NULL,
	`started_at` text NOT NULL,
	`finished_at` text NOT NULL,
	`actor` text NOT NULL,
	`provider` text NOT NULL,
	`model` text,
	`usage_reported` integer NOT NULL,
	`input_tokens` integer DEFAULT 0 NOT NULL,
	`cached_tokens` integer DEFAULT 0 NOT NULL,
	`output_tokens` integer DEFAULT 0 NOT NULL,
	`cost_usd` real,
	`jobs` text DEFAULT '[]' NOT NULL,
	`outcome` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `agent_run_started_idx` ON `agent_run` (`started_at`);