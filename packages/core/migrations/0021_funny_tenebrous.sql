ALTER TABLE `listing` ADD `reappeared_at` text;--> statement-breakpoint
ALTER TABLE `message` ADD `month` text;--> statement-breakpoint
ALTER TABLE `message` ADD `problem` text;--> statement-breakpoint
CREATE UNIQUE INDEX `message_month_unique` ON `message` (`month`);