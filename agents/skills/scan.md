# Scan playbook

A scan job asks one question: does this broker show a listing for this person? A job with `"purpose": "recheck"` follows the [recheck playbook](recheck.md) instead; `spot_check` is an ordinary scan, run after a parent company's opt-out was confirmed. Read [AGENTS.md](../../AGENTS.md) first; its rules apply here.

## 1. Get a job

```sh
pd --actor <your-agent-name> next --kind scan   # or no --kind for whatever is due
```

If `job` is `null`, stop: nothing is due. Otherwise you have a job like this (values are examples):

```json
{
  "id": "scn_7k2m9q4x1c",
  "kind": "scan",
  "broker": {
    "slug": "fastpeoplesearch",
    "domain": "fastpeoplesearch.com",
    "search": { "by": ["name"], "match_hints": ["age", "city", "relatives"] }
  },
  "search": {
    "names": ["Jane Q Doe"],
    "cities": ["Tempe, AZ"],
    "urls": ["https://www.fastpeoplesearch.com/name/jane-q-doe_tempe-az"]
  },
  "match": { "age": 36, "pastCities": ["Mesa, AZ"], "relatives": ["John Doe"] },
  "leaseExpiresAt": "..."
}
```

`search` holds what you may type into the site. `match` holds what you use to judge results. **Never type `match` values into a site.** Finish before `leaseExpiresAt`, or the job goes to another agent.

## 2. Search

1. Open each URL in `search.urls`. If there are none, use the broker's search form with `search.names` and `search.cities`.
2. If `broker.search.by` includes `phone` or `email` and the job gave you some, search those too, in the site's own search box only.
3. The search URLs in the catalog haven't all been checked on the live sites yet. If one leads to an error or a page that isn't a search result, use the site's own search box instead, and mention what worked in your final summary (no personal details) so it can be added to `agents/broker-notes/<slug>.md`.
4. Read `broker.notes` and `agents/broker-notes/<slug>.md` (if it exists) for site quirks.
5. If the site asks to allow notifications, your location or anything else, never allow it (rule 11 in `AGENTS.md`): press No thanks or Close, or ignore it. If it asks for an email address before it shows the results, don't give one (rule 12): stop and report `blocked` with `"botCheck": {"vendor": "site", "kind": "email_wall"}`, without `wait_for_person`.
6. Ad walls ("Unlock more content", "View a short ad") are hidden for you. If a pop-up still covers the results, call `clear_overlays` (rule 13 in `AGENTS.md`). For a cookie banner, press its most private choice first. If the results only show after an ad, go by the job's `adWalls`: `skip` means report `blocked` with `"botCheck": {"vendor": "site", "kind": "ad_wall"}`, `watch` means call `watch_ad` once.
7. If you hit a simple picture CAPTCHA, follow rule 3 in `AGENTS.md`: two tries, then stop. A "Verify you are human" checkbox gets one tick. An access-denied page ("Sorry, you have been blocked") or a sign-in wall: report `blocked` with `botCheck` at once, without `wait_for_person`; nobody can pass those. For any other check (a "verify you are human" page, press-and-hold, a slider), or when both tries fail, hand it to a person with `wait_for_person` when you have it (see Handing a check to a person in `AGENTS.md`) and carry on if they answer `done`. Otherwise **stop** and report `blocked` with `botCheck` (see CAPTCHAs in `AGENTS.md`); the person gets the search links and looks by hand.

## 3. Judge each result

A result is a listing for this person only if the name matches **and** at least one more thing lines up:

| Signal            | Counts when                                                          |
| ----------------- | -------------------------------------------------------------------- |
| `age`             | within 1 year of `match.age`                                         |
| `city`            | a current or past city (`search.cities`, `match.pastCities`) appears |
| `relatives`       | a listed relative matches `match.relatives`                          |
| `phone` / `email` | the site shows one the job gave you                                  |

Set `confidence` from 0 to 100:

- **90+**: name plus two or more other signals.
- **70 to 89**: name plus one strong signal (age, or a relative).
- **Below 70**: name plus city only, or anything you're unsure about. These go to a person to review, so it's fine to be cautious.

Never report a listing that only shares the name. Opting out a stranger is worse than missing one.

## 4. Capture evidence

For each listing you report, save a full-page screenshot and pass its path as `evidence`. If you were given an output folder, save it there (the built-in agent's browser can only write there); otherwise use a temporary folder such as `/tmp/pd-evidence/`. `pd report` encrypts the file into the vault; delete your copy afterward if you made one.

## 5. Report

No listing:

```sh
pd --actor <your-agent-name> report scn_7k2m9q4x1c --result not_found
```

Blocked or broken: `--result blocked` or `--result error`.

Listings found: write a JSON file and pass it with `--input` (or `-` for stdin):

```json
{
  "result": "found",
  "listings": [
    {
      "url": "https://www.fastpeoplesearch.com/jane-doe_id_XYZ",
      "matched": ["name", "city", "age"],
      "confidence": 92,
      "evidence": "/tmp/pd-evidence/scn_7k2m9q4x1c-1.png"
    }
  ]
}
```

`matched` lists the kinds of signals that matched, from: name, alias, age, city, address, phone, email, relative. Never the values; anything else is rejected. The listing URL must be on the broker's domain.

## 6. Repeat

Run `pd next` again until it returns `null`.
