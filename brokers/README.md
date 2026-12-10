# Broker catalog

These are the shipped entries. People can also add sites, or change shipped ones, from the dashboard's **Broker catalog** page (or `pd brokers add` and `edit`); those live in the install's database, not here, so updates keep them. **Copy YAML to share** there (or `pd brokers draft <slug>`) gives a file to add here in a pull request.

One YAML file per data broker. Agents and the dashboard both read these files, and `pd brokers validate` checks them against the schema in `packages/core/src/catalog/schema.ts`. Start from [`_template.yaml`](_template.yaml).

## Writing an entry

- Write it in your own words. Opt-out URLs and steps are facts; the way another list describes them is not ours to copy.
- Cite where each fact came from under `sources`.
- `opt_out.needs` lists the only identifiers an agent is given for that broker. Keep it to what the form asks for.
- Mark an entry `verified` only after checking it on the live site.
- Leave `jurisdictions` out for a site that serves the whole country: it then covers every enabled state, including ones enabled later. List states only when a site is limited to some of them.
- `legal_basis` is what an opt-out rests on where the person's state has no law to cite: almost always `voluntary`, the site's own policy. For residents of a state with one, `pd` cites that law instead; see `PRIVACY_LAWS` in `packages/core/src/jurisdictions.ts`.

## Status of the v1 catalog (Dec 2026)

- 30 sites from the opt-out playbook, written fresh. Opt-out addresses come from BADBOOL (updated Dec 5 2026) where it lists them.
- 15 tier 3 long-tail sites added from BADBOOL's remaining people search entries (Dec 6 2026). FreePeopleDirectory isn't a file of its own: Spokeo's opt-out covers it. PeopleByName is left out because its directory was retired and BADBOOL found no way to opt out of its phone search. Classmates.com has no file of its own either: Intelius's opt-out already lists it.
- Archives.com, FamilySearch and Searchbug need an account (or a trial or card) to search, so a person collects the record links, as with Ancestry. Searchbug has no dedicated opt-out form; a person asks them by phone, text, its contact form or chat. FaceCheck.ID, like PimEyes, is searched by face and needs a redacted ID or a selfie.
- 4 sites added from California's 2026 data broker registry (Dec 6 2026): Nuwber (people search), and ContactOut, Apollo.io and People Data Labs (work contact data). Most of the registry's other entries are marketing and ad-tech companies with no consumer-facing listing; a California resident's DROP request reaches them. InfoPay's other brands (Propertychecker, RecordsFinder and more) each have their own opt-out page and aren't covered by InfoTracer's yet.
- 5 sites added from a household's new-broker watch (Dec 7 2026): AddressSearch (its own removal form), InstantPeopleFinder, LookUpAnyone and Phonesbook (all three PeopleConnect brands removed through Intelius's suppression, so they name `parent: intelius` and are spot-checked after it), and OpenNPI, which republishes the federal NPI registry of health care providers and has no opt-out: a provider changes their NPPES record to business details instead.
- **Not yet checked on the live sites.** No entry has `verified` set. Search URLs in particular are best guesses; agents fall back to each site's search box and record what worked in `agents/broker-notes/`. Turnaround times are estimates until real runs replace them.
- **Arizona caveat.** On Dec 5 2026 BADBOOL dropped FastPeopleSearch, FamilyTreeNow, USPhoneBook, Cyber Background Checks and TruePeopleSearch, because they had stopped removing addresses for people in states without a privacy law. Those entries carry `honors: privacy_law_states`: they're still scanned so the exposure is visible, but expect their opt-outs to be refused for Arizona residents. California residents can cite the CCPA, so these are more likely to work for them.
- Acxiom, LexisNexis, ZoomInfo, Apollo.io, People Data Labs, PimEyes and FaceCheck.ID can't be searched by an agent, and Ancestry, ContactOut and Google Results About You need the person's own account. These skip scanning and go straight to opt-outs or human steps in phase 3.
- **Work contact sites** (`category: b2b`: ZoomInfo, Apollo.io, People Data Labs, ContactOut) are found by work email, which agents don't have, so their opt-outs always go to a person.

## Credits

Research for this catalog draws on the [Big Ass Data Broker Opt-Out List](https://github.com/yaelwrites/Big-Ass-Data-Broker-Opt-Out-List) (BADBOOL) by Yael Grauer and contributors, licensed CC BY-NC-SA 4.0. Its text is not reproduced here.

## How tricky sites are handled

- **Opt-outs by email** (`method: email` with `opt_out.email`): when the person turns on "Send opt-out emails from this inbox" in Settings, the app writes the request itself from their opt-out inbox, with only the fields in `needs` and the privacy law that applies to them. A reply with a link is picked up like any confirmation. Without sending on, it's a task, as below.
- **An address to write to when the form blocks the agent** (`opt_out.email` on a form site, taken from a state broker registry and cited in `sources`): a form the site blocked is emailed instead, once, and the person's task for the block closes.
- **A step only a person can do** (`method: email` without sending turned on, `phone`, `mail` or `account`, or a `human` step with `task: phone` or `payment`, as on Whitepages): no agent job. The person gets a task with the opt-out link and what to expect; marking it done counts the opt-out as sent and schedules a recheck.
- **Face search sites** (`category: face_search`, PimEyes and FaceCheck.ID): their opt-outs start from a photo of the person's face, so they always go to the person as a step with the link and what to bring; no agent job.
- **Photo ID** (`needs_id: true`, or a `human` step with `task: id_upload`, as on MyLife and LexisNexis): the person is asked first, and every ask names the `optout.send_id_without_asking` setting. Only a person can answer the ask or change that setting. With a yes (or auto-send) and a redacted ID on file, the agent files it.
- **One opt-out per email** (`one_per_email: true`, as on BeenVerified and Clustal): the second and later listings get a plus-address of the person's opt-out email, so that address has to accept `+tags`.
- **Records behind an account** (`requires_account: true`, as on Ancestry): agents don't use accounts, so a person adds the record URLs with `pd listing add <person> <broker> <url>`, the agent files them, and the person gets a task to recheck them.
- **Brand sites removed through a parent** (`method: parent` with `parent`, as on FastPeopleSearch, TruePeopleSearch and 8 more under PeopleFinders, Dec 10 2026): a listing found on the brand files one opt-out at the parent for that person, never at the brand. Once the parent's is through, the brand's listing counts as sent and gets its own recheck there; still listed files the parent's again, and a refusal there fails the brand's listing. The mapping follows DuckDuckGo's open-source broker recipes, which route these sites the same way.
- **A second form behind the email link** (`confirm_form: true`, as on PeopleFinders): the confirm job carries the opt-out's fields, minus the listing URL, so it can fill in the record suppression form the link opens.
- **Email confirmation** (`needs_email_confirm: true`, as on Spokeo): the agent reports `awaiting_confirmation`. With the person's opt-out inbox connected (`pd person mailbox set`), a confirm job opens the link from the email; otherwise the person gets a task to click it.
