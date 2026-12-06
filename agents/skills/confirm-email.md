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

The link is always on the broker's own domain; links anywhere else are dropped before you see them.

## 2. Open the link

1. Open `link`.
2. If the page asks you to press a button to finish ("Confirm removal", "Yes, remove"), press it. Don't fill in anything else: you have no `fields` here.
3. Take a screenshot of the result if you like; it isn't required.

## 3. Report

| What you see                                       | Report      |
| -------------------------------------------------- | ----------- |
| "Your request is confirmed", "Removal in progress" | `confirmed` |
| A CAPTCHA or bot check                             | `blocked`   |
| "Link expired", "Invalid token", a 404             | `expired`   |
| The site is down or something else went wrong      | `error`     |

```sh
pd --actor <your-agent-name> report cnf_2x8k... --result confirmed
```

`confirmed` counts the opt-out as sent and schedules a recheck. `blocked` and `expired` send the person a task to click a fresh link. `error` is retried after a day.
