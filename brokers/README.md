# Broker catalog

One YAML file per data broker. Agents and the dashboard both read these files, and `pd brokers validate` checks them against the schema in `packages/core/src/catalog/schema.ts`. Start from [`_template.yaml`](_template.yaml).

## Writing an entry

- Write it in your own words. Opt-out URLs and steps are facts; the way another list describes them is not ours to copy.
- Cite where each fact came from under `sources`.
- `opt_out.needs` lists the only identifiers an agent is given for that broker. Keep it to what the form asks for.
- Mark an entry `verified` only after checking it on the live site.
- v1 enables Arizona only, so `jurisdictions` stays `[AZ]`.

## Status of the v1 catalog (Dec 2026)

- 30 sites from the opt-out playbook, written fresh. Opt-out addresses come from BADBOOL (updated Dec 5 2026) where it lists them.
- **Not yet checked on the live sites.** No entry has `verified` set. Search URLs in particular are best guesses; agents fall back to each site's search box and record what worked in `agents/broker-notes/`. Turnaround times are estimates until real runs replace them.
- **Arizona caveat.** On Dec 5 2026 BADBOOL dropped FastPeopleSearch, FamilyTreeNow, USPhoneBook, Cyber Background Checks and TruePeopleSearch, because they had stopped removing addresses for people in states without a privacy law. Those entries carry `honors: privacy_law_states`: they're still scanned so the exposure is visible, but expect their opt-outs to be refused for Arizona residents.
- Acxiom, LexisNexis, ZoomInfo and PimEyes can't be searched by an agent, and Ancestry and Google Results About You need the person's own account. These skip scanning and go straight to opt-outs or human steps in phase 3.

## Credits

Research for this catalog draws on the [Big Ass Data Broker Opt-Out List](https://github.com/yaelwrites/Big-Ass-Data-Broker-Opt-Out-List) (BADBOOL) by Yael Grauer and contributors, licensed CC BY-NC-SA 4.0. Its text is not reproduced here.
