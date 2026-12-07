# Broker watch playbook

A watch job asks: are there data brokers the catalog doesn't know about? It involves no one's personal details. Read [AGENTS.md](../../AGENTS.md) first.

## 1. Get a job

```sh
pd --actor <your-agent-name> next --kind watch
```

```json
{
  "id": "wch_7k2m9q4x1c",
  "kind": "watch",
  "sources": ["https://github.com/yaelwrites/Big-Ass-Data-Broker-Opt-Out-List"],
  "known": ["beenverified.com", "spokeo.com", "..."],
  "maxBrokers": 20
}
```

## 2. Look

1. Open each URL in `sources` and read its list of brokers and opt-out links.
2. Note each **people-search, background-check or public-records site** that lists individuals (not ad-tech or marketing data firms, which this project handles separately), whose domain is not in `known` and isn't a subdomain of one.
3. Skip sites that are gone (domain for sale, shut down) and sites the source marks as defunct.

## 3. Report

Up to `maxBrokers`, the most widely used first. Give each one's name and bare domain (`example.com`, no `www.`, no path):

```json
{
  "result": "found",
  "brokers": [{ "name": "Example Lookup", "domain": "examplelookup.com" }]
}
```

```sh
pd --actor <your-agent-name> report wch_7k2m9q4x1c --input report.json
```

None missing: `--result not_found`. The source wouldn't load: `--result blocked` or `error`.

`pd` asks the household about each new domain once: a person can have an agent draft its entry (a draft job, see [`draft.md`](draft.md)), write it in the dashboard, or skip it. Don't copy any source's text into the catalog, and don't draft or add entries from a watch job.
