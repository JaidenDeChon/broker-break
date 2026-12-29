# Opt-out playbook

An opt-out job asks a broker to remove one listing, or to suppress one person's records: for brokers nobody can search (marketing data), and for a parent company whose one opt-out covers its brand sites (like PeopleFinders for FastPeopleSearch and TruePeopleSearch). A job with no `listingId` is the second kind; its form finds the person's records itself from `fields`. Read [AGENTS.md](../../AGENTS.md) first; its rules apply here.

## 1. Get a job

```sh
pd --actor <your-agent-name> next --kind optout
```

If `job` is `null`, stop. Otherwise you have a job like this (values are examples):

```json
{
  "id": "opt_4m2k8q1x7c",
  "kind": "optout",
  "listingId": "lst_9q3m...",
  "broker": {
    "slug": "fastpeoplesearch",
    "domain": "fastpeoplesearch.com",
    "optOut": {
      "method": "form",
      "url": "https://www.fastpeoplesearch.com/removal",
      "needs_email_confirm": true,
      "captcha": true,
      "honors": "everyone",
      "steps": [{ "action": "wait_for_email" }]
    },
    "notes": "..."
  },
  "fields": {
    "listing_url": "https://www.fastpeoplesearch.com/jane-doe_id_XYZ",
    "optout_email": "jane.optout@example.com"
  },
  "leaseExpiresAt": "..."
}
```

`fields` holds everything you may type into the form, and nothing else. Some jobs also have `files.redactedId`: a redacted photo ID the person approved sending to this site. It's deleted when you report the job or its lease runs out, so finish before `leaseExpiresAt`.

If you run `pd next --files-dir <dir>`, handed-out files go in that folder: pass the same `--files-dir` to `pd report`. Through `bin/pd`, paths are inside the container, so a browser running on your computer can't open `files` or hand back evidence; jobs that need a file are best left to the built-in agent (`pd agent run`).

## 2. File the request

1. Open `broker.optOut.url` (or, for `method: email`, see step 4).
2. Follow `broker.optOut.steps` in order, and read `broker.notes` and `agents/broker-notes/<slug>.md` for quirks.
3. Fill only what the form requires, using `fields`. The opt-out email goes only into this opt-out form, never into a newsletter, alerts or "see your report" box, and never allow a site a browser permission (rules 11 and 12 in `AGENTS.md`). Leave optional fields empty. If a required field asks for something `fields` doesn't have, **stop** and report `needs_human` with `step: manual`.
4. Brokers that take opt-outs by email, phone, letter or account never become agent jobs; the person gets a task.
5. Where the form has a free-text reason: if the job has `legal`, the person's state privacy law covers them, so use `legal.reason` exactly as given. Where the form asks which law or which state, pick the one `legal.law` names; where it asks "Are you a resident of …?", answer for that state only. Otherwise use the site's own policy, not the law (Arizona has no general privacy law, so don't claim one). This wording works:

   > Please remove this listing and suppress my information under your published opt-out policy. I don't want my personal information shown on your site.

6. Upload a file only if the job lists it under `files`, only on this site's opt-out form, and only where the form asks for an ID.
7. Submit, then take a screenshot of the confirmation page.

## 3. Stop for a person when you hit

| What you see                                                                             | Report                           |
| ---------------------------------------------------------------------------------------- | -------------------------------- |
| A CAPTCHA you couldn't pass in two tries (rule 3), "verify you're human", or a bot block | `blocked`, with `botCheck`       |
| An automated call or a code sent by text                                                 | `needs_human`, `step: phone`     |
| A request for ID the job didn't include                                                  | `needs_human`, `step: id_upload` |
| A fee or a paid account                                                                  | `needs_human`, `step: payment`   |
| Account creation, or anything else you can't do                                          | `needs_human`, `step: manual`    |
| A refusal, such as "only for residents of CA"                                            | `refused`                        |

Give a simple picture CAPTCHA two tries at most (rule 3 in `AGENTS.md`). Before reporting `blocked` for a bot check a person could pass, hand it to a person with `wait_for_person` when you have it; never for an access-denied page ("Sorry, you have been blocked"), which you report `blocked` at once (Handing a check to a person in `AGENTS.md`), and carry on if they answer `done`. Never create an account or pay. If `broker.optOut.honors` is `privacy_law_states`, the site has been seen refusing people in states without a privacy law. Try anyway; if it refuses, report `refused`.

## 4. Report

```sh
pd --actor <your-agent-name> report opt_4m2k8q1x7c --result submitted --ref A12345 --evidence /tmp/pd-evidence/opt_4m2k8q1x7c.png
```

- `submitted`: the site accepted the request.
- `awaiting_confirmation`: the site accepted it but sends an email with a link to click. If the person's opt-out inbox is connected, a confirm job opens the link; otherwise (or if nothing arrives within two days) the person gets a task to click it. The recheck is scheduled after that.
- `needs_human --step <step>`: see the table above. A task goes to the person; when they finish it, the request counts as sent.
- `refused`, `blocked` or `error`.

`--ref` is the confirmation or ticket number the site showed, if any (letters, digits, `-`, `_`, `.` and `#` only). Pass the confirmation screenshot with `--evidence`; it's sealed into the vault. Delete your own copy afterward (with `--files-dir`, the screenshot has to be in that folder, and is deleted for you).

After a submission, Broker Break schedules a recheck once the broker's usual turnaround has passed. If the listing is still there, it's filed again, up to three times.

## 5. Repeat

Run `pd next` again until it returns `null`.
