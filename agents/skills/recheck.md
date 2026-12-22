# Recheck playbook

A recheck is a scan job with `"purpose": "recheck"`. An opt-out was filed for some of this person's listings on this broker, and the broker's turnaround has passed. Your job is to see whether those listings are gone. Read [AGENTS.md](../../AGENTS.md) and the [scan playbook](scan.md) first.

## What's different from a scan

The job has a `recheck.urls` list: the listings the opt-outs were for.

1. Open each URL in `recheck.urls`.
   - If the page still shows this person's listing, report it as a listing (same format as a scan, with evidence).
   - If the page is gone, shows "not found", redirects to a search page, or shows someone else, it's removed. Don't report it.
2. Then run the search from `search.urls` as in a normal scan, and report any listing for this person you find there too. A listing that moved to a new URL is still a listing.
3. Never allow a site a browser permission, and never give an email address to see a page (rules 11 and 12 in `AGENTS.md`). A page that wants an email address first is `blocked` with `"botCheck": {"vendor": "site", "kind": "email_wall"}`; nothing is decided.
4. If a page is blocked (a CAPTCHA you couldn't pass in two tries under rule 3 in `AGENTS.md`, or a bot check), and it's a check a person could pass (not an access-denied page or a sign-in wall), first hand it to a person with `wait_for_person` when you have it (Handing a check to a person in `AGENTS.md`) and carry on if they answer `done`; otherwise report `blocked` with `botCheck`; nothing is decided, and the person gets a search-by-hand task with the listing to look at, or the recheck runs again later.

Report `found` with the listings that are still there, or `not_found` if all of them are gone:

```sh
pd --actor <your-agent-name> report scn_8x2k... --result not_found
```

Each rechecked listing that you didn't report is marked removed. One you did report is filed again, up to three times; after that it's marked failed for a person to look at.

Records that only show to signed-in accounts aren't rechecked by agents; the person gets a task to check them.

If this broker is a parent company, Broker Break also re-searches two of its brands once the removal is confirmed (a "spot_check" scan). Those are ordinary scans.
