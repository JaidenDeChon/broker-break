# Opt-out playbook

An opt-out job asks a broker to remove one listing, or, for brokers nobody can search (marketing data), to suppress one person's records. Read [AGENTS.md](../../AGENTS.md) first; its rules apply here.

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

`fields` holds everything you may type into the form, and nothing else. Some jobs also have `files.redactedId`: a redacted photo ID the person approved sending to this site. Finish before `leaseExpiresAt`.

## 2. File the request

1. Open `broker.optOut.url` (or, for `method: email`, see step 4).
2. Follow `broker.optOut.steps` in order, and read `broker.notes` and `agents/broker-notes/<slug>.md` for quirks.
3. Fill only what the form requires, using `fields`. Leave optional fields empty. If a required field asks for something `fields` doesn't have, **stop** and report `needs_human` with `step: manual`.
4. For `method: email`, you can't send email. Report `needs_human` with `step: manual`; the person sends it.
5. Where the form has a free-text reason, use the site's own policy, not the law. Arizona has no general privacy law, so don't claim one. This wording works:

   > Please remove this listing and suppress my information under your published opt-out policy. I don't want my personal information shown on your site.

6. Upload a file only if the job lists it under `files`, only on this site's opt-out form, and only where the form asks for an ID.
7. Submit, then take a screenshot of the confirmation page.

## 3. Stop for a person when you hit

| What you see                                     | Report                           |
| ------------------------------------------------ | -------------------------------- |
| A CAPTCHA, "verify you're human", or a bot block | `blocked`                        |
| An automated call or a code sent by text         | `needs_human`, `step: phone`     |
| A request for ID the job didn't include          | `needs_human`, `step: id_upload` |
| A fee or a paid account                          | `needs_human`, `step: payment`   |
| Account creation, or anything else you can't do  | `needs_human`, `step: manual`    |
| A refusal, such as "only for residents of CA"    | `refused`                        |

Never solve or bypass a CAPTCHA, create an account, or pay. If `broker.optOut.honors` is `privacy_law_states`, the site has been seen refusing people in states without a privacy law. Try anyway; if it refuses, report `refused`.

## 4. Report

```sh
pd --actor <your-agent-name> report opt_4m2k8q1x7c --result submitted --ref A12345 --evidence /tmp/pd-evidence/opt_4m2k8q1x7c.png
```

- `submitted`: the site accepted the request.
- `awaiting_confirmation`: the site accepted it but sends an email with a link to click. The confirm-email job handles that.
- `needs_human --step <step>`: see the table above. A task goes to the person; when they finish it, the request counts as sent.
- `refused`, `blocked` or `error`.

`--ref` is the confirmation or ticket number the site showed, if any (letters, digits, `-`, `_`, `.` and `#` only). Pass the confirmation screenshot with `--evidence`; it's sealed into the vault.

After a submission, Broker Break schedules a recheck once the broker's usual turnaround has passed. If the listing is still there, it's filed again, up to three times.

## 5. Repeat

Run `pd next` again until it returns `null`.
