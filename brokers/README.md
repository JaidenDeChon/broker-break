# Broker catalog

One YAML file per data broker. Agents and the dashboard both read these files, and `pd brokers validate` checks them against the schema in `packages/core/src/catalog/schema.ts`. Start from [`_template.yaml`](_template.yaml).

## Writing an entry

- Write it in your own words. Opt-out URLs and steps are facts; the way another list describes them is not ours to copy.
- Cite where each fact came from under `sources`.
- `opt_out.needs` lists the only identifiers an agent is given for that broker. Keep it to what the form asks for.
- Mark an entry `verified` only after checking it on the live site.
- v1 enables Arizona only, so `jurisdictions` stays `[AZ]`.

## Credits

Research for this catalog draws on the [Big Ass Data Broker Opt-Out List](https://github.com/yaelwrites/Big-Ass-Data-Broker-Opt-Out-List) (BADBOOL) by Yael Grauer and contributors, licensed CC BY-NC-SA 4.0. Its text is not reproduced here.
