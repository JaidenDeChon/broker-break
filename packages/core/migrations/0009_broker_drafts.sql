ALTER TABLE `broker` ADD `draft_status` text;--> statement-breakpoint
ALTER TABLE `web_job` ADD `broker_slug` text REFERENCES broker(slug) ON DELETE set null;