-- Drafts saved before catalog entries could leave out their states kept the old default list.
-- Without a list an entry covers every enabled state, like the catalog's national sites.
UPDATE `broker` SET `entry` = json_remove(`entry`, '$.jurisdictions') WHERE `in_catalog` = 0 OR `catalog_version` = 'local-draft';
