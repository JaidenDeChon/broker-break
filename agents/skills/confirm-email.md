# Confirm-email playbook

Some brokers only act on an opt-out after you click a link they email. Broker Break reads the person's opt-out inbox, keeps only the link, and hands it to you as a confirm job. Read [AGENTS.md](../../AGENTS.md) first.

## 1. Get a job

```sh
pd --actor <your-agent-name> next --kind confirm
```

```json
{
  "id": "cnf_2x8k...",
  "kind": "confirm",
  "broker": { "slug": "spokeo", "name": "Spokeo", "domain": "spokeo.com" },
  "link": "https://www.spokeo.com/optout/confirm?token=...",
  "leaseExpiresAt": "..."
}
```

The link comes from an email signed by the broker's own domain and points at that domain; anything else is dropped before you see it. If the page sends you to a different site, stop and report `error`. Never type personal details here unless the job has `fields`, and then only those.

## 2. Open the link

1. Open `link`.
2. If the page asks you to press a button to finish ("Confirm removal", "Yes, remove"), press it.
3. Some sites (`fields` in the job, like PeopleFinders) open a second form behind the link: a record suppression form that asks for a birth year, street address, city and state, then lists records to tick. Fill only what it requires from `fields`, tick only the records that match the person (rule 7: leave a record you're unsure about), and submit. A record list that matches nobody, or a field you don't have, is `blocked` (the person finishes it). Without `fields`, don't fill anything in.
4. Take a screenshot of the result if you like; it isn't required.

## 3. Report

| What you see                                                      | Report      |
| ----------------------------------------------------------------- | ----------- |
| "Your request is confirmed", "Removal in progress"                | `confirmed` |
| A CAPTCHA you couldn't pass in two tries (rule 3), or a bot check | `blocked`   |
| "Link expired", "Invalid token", a 404                            | `expired`   |
| The site is down or something else went wrong                     | `error`     |

```sh
pd --actor <your-agent-name> report cnf_2x8k... --result confirmed
```

`confirmed` counts the opt-out as sent and schedules a recheck. `blocked` and `expired` send the person a task to click a fresh link. `error` is retried after a day.
