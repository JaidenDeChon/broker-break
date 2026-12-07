-- Searches a site turned away were "captcha" tasks with nothing to act on. They become "search" tasks,
-- which carry the search links and take the listings a person finds.
UPDATE `task` SET
  `kind` = 'search',
  `notes` = coalesce((SELECT `name` FROM `broker` WHERE `broker`.`slug` = `task`.`broker_slug`), `task`.`broker_slug`)
    || ' turned the agent away (a bot check or a login wall), so it couldn''t look for this person there. Search the site yourself, then save the address of each listing that''s them, or answer not listed. If you skip, the agent tries again in 24 hours.'
WHERE `kind` = 'captcha' AND `request_id` IS NULL AND `listing_id` IS NULL
  AND `person_id` IS NOT NULL AND `broker_slug` IS NOT NULL AND `done_at` IS NULL;
--> statement-breakpoint
-- One open search per person and site: each retry used to add another.
UPDATE `task` SET `done_at` = strftime('%Y-%m-%dT%H:%M:%fZ','now'), `decision` = 'skip'
WHERE `kind` = 'search' AND `done_at` IS NULL AND `id` NOT IN (
  SELECT `id` FROM (
    SELECT `id`, row_number() OVER (PARTITION BY `person_id`, `broker_slug` ORDER BY `created_at` DESC) AS `n`
    FROM `task` WHERE `kind` = 'search' AND `done_at` IS NULL
  ) WHERE `n` = 1
);
