ALTER TABLE `listing` ADD `status_changed_at` text;--> statement-breakpoint
-- Listings from before this column: the last sighting is the best guess at when a changed status last moved.
UPDATE `listing` SET `status_changed_at` = `last_seen` WHERE `status` <> 'found';