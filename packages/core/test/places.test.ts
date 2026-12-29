import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import companies from "../data/companies.json";
import { setAutopilot } from "../src/autopilot-switch";
import { chosenCompanies, companyOf, listCompanies, syncCompanies } from "../src/companies";
import { type Context, initialize, openContext } from "../src/context";
import { nextJob } from "../src/jobs";
import { enforcementOf, JURISDICTIONS, listJurisdictions, privacyLawOf, requireHome } from "../src/jurisdictions";
import { firstLetter, NATIVE_LANGUAGES, nativeFirstLetter } from "../src/letter-text";
import { firstLetterTo } from "../src/letters";
import { listOnceSteps } from "../src/once-steps";
import { addIdentifier, addPerson, listPeople } from "../src/people";
import { isAbroad, PLACES } from "../src/places";
import { readOtherLanguages } from "../src/reply-languages";
import { tempPaths } from "./helpers";

describe("places outside the US", () => {
  test("each has its own code, and never one of a US state", () => {
    const codes = PLACES.map((p) => p.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(PLACES.filter((p) => p.eea)).toHaveLength(30); // 27 EU countries, Iceland, Liechtenstein and Norway
    for (const code of codes) expect(code).toMatch(/^int-[a-z]{2}(-[a-z]{2})?$/);
    expect(isAbroad("DE")).toBe(false);
    expect(isAbroad("int-de")).toBe(true);
    for (const p of PLACES) {
      if (p.language) expect(NATIVE_LANGUAGES).toContain(p.language);
      if (p.regulator) expect(p.regulator.page).toStartWith("http");
      // A regulator only comes with a law it looks after.
      if (p.regulator) expect(p.law).toBeDefined();
      if (p.eea) expect(p.law?.name).toContain("GDPR");
    }
  });

  test("a home is a US state first, then a country, by code or name", () => {
    expect(requireHome("Arizona")).toBe("AZ");
    expect(requireHome("Georgia")).toBe("GA");
    expect(requireHome("int-ge")).toBe("int-ge");
    expect(requireHome("germany")).toBe("int-de");
    expect(() => requireHome("Narnia")).toThrow("not a US state, DC or a country");
    expect(listJurisdictions().filter((j) => !j.abroad)).toHaveLength(Object.keys(JURISDICTIONS).length);
  });

  test("a letter cites the law where someone lives, and asks anyway if it doesn't cover the company", () => {
    const uk = privacyLawOf("int-gb")!;
    expect(uk.reason).toStartWith("I live in the United Kingdom. Under Article 17(1) of the UK");
    expect(uk.reason).toContain("If this law doesn't cover you");
    expect(privacyLawOf("int-ca-qc")!.reason).toStartWith("I live in Quebec, Canada.");
    expect(enforcementOf("int-gb")).toMatchObject({
      regulator: "the Information Commission's Office (ICO)",
      answerDays: 30,
    });
    // No law that gives a right to this: none is claimed, and there's nobody to complain to.
    expect(privacyLawOf("int-np")).toBeUndefined();
    expect(enforcementOf("int-np")).toBeUndefined();
    // Delaware stays Delaware.
    expect(privacyLawOf("DE")!.name).toContain("Delaware");
  });
});

describe("letters in a company's own language", () => {
  const facts = {
    company: "Adressen GmbH",
    fields: { name: "Jane Doe", city: "Berlin, Germany", email: ["jane@example.com"] },
    ref: "BB-TEST0001",
  };

  test("the English letter is under it, with the same details and reference", () => {
    for (const language of NATIVE_LANGUAGES) {
      const { subject, text } = nativeFirstLetter(facts, language, []);
      expect(subject).toEndWith("[BB-TEST0001]");
      const [own, english] = text.split("In English:\n\n");
      expect(english).toBe(firstLetter(facts).text);
      for (const detail of ["Jane Doe", "Berlin, Germany", "jane@example.com", "BB-TEST0001"])
        expect(own).toContain(detail);
    }
  });

  test("a language we have no letter in gets the English one", () => {
    expect(nativeFirstLetter(facts, "xx", [])).toEqual(firstLetter(facts));
  });
});

describe("reading answers in other languages", () => {
  const read = (text: string) => readOtherLanguages(text.toLowerCase())?.meaning;

  test("what closes a request, asks for an ID or says it arrived", () => {
    expect(read("Wir haben Ihre Daten gelöscht.")).toBe("done");
    expect(read("Es sind keine Daten zu Ihrer Person gespeichert.")).toBe("no_record");
    expect(read("Bitte senden Sie uns eine Ausweiskopie.")).toBe("wants_id");
    expect(read("Ihre Anfrage ist bei uns eingegangen.")).toBe("received");
    expect(read("Vos données ont été supprimées de notre base.")).toBe("done");
    expect(read("Nous n'avons aucune donnée vous concernant.")).toBe("no_record");
    expect(read("Hemos eliminado sus datos de nuestra base.")).toBe("done");
    expect(read("Os seus dados foram eliminados.")).toBe("done");
    expect(read("Abbiamo cancellato i suoi dati.")).toBe("done");
    expect(read("Wij hebben uw gegevens verwijderd.")).toBe("done");
    expect(read("Kişisel verileriniz silinmiştir.")).toBe("done");
    expect(read("我们已删除您的个人信息。")).toBe("done");
    expect(read("我們沒有您的個人資料。")).toBe("no_record");
  });

  test("a promise, a condition, a refusal or a question closes nothing", () => {
    for (const text of [
      "Ihre Daten werden gelöscht, sobald wir Ihre Identität geprüft haben.",
      "Wir haben Ihre Daten nicht gelöscht.",
      "Haben Sie Ihre Daten bereits gelöscht?",
      "Vos données seront supprimées dans 30 jours.",
      "No hemos eliminado sus datos.",
      "Seus dados não foram removidos.",
      "我们无法删除您的信息。",
      "Wij hebben uw gegevens niet verwijderd.",
    ]) {
      expect([text, ["done", "no_record"].includes(read(text) ?? "")]).toEqual([text, false]);
    }
  });
});

describe("someone outside the US", () => {
  let paths: ReturnType<typeof tempPaths>;
  let catalogDir: string;
  let ctx: Context;
  const NOW = new Date("2026-12-29T12:00:00Z");
  beforeEach(async () => {
    paths = tempPaths();
    catalogDir = mkdtempSync(join(tmpdir(), "pd-brokers-"));
    process.env.PD_BROKERS_DIR = catalogDir;
    await initialize(paths, { actor: "test" });
    ctx = await openContext(paths, "dashboard");
  });
  afterEach(() => {
    paths.cleanup();
    rmSync(catalogDir, { recursive: true, force: true });
    delete process.env.PD_BROKERS_DIR;
  });

  const inGermany = () =>
    addPerson(ctx, {
      displayName: "Jane",
      jurisdiction: "Germany",
      consent: true,
      identifiers: [
        { kind: "name", value: "Jane Doe" },
        { kind: "city", value: "Berlin,  Germany" },
        { kind: "phone", value: "+49 30 1234567" },
      ],
    });

  test("has a phone number and a city of their own country", () => {
    const p = inGermany();
    expect(listPeople(ctx)[0]).toMatchObject({ jurisdiction: "int-de", abroad: true });
    expect(() => addIdentifier(ctx, p.id, { kind: "phone", value: "602-555-0100" })).toThrow("country code");
    expect(() => addIdentifier(ctx, p.id, { kind: "city", value: "Berlin" })).toThrow("City, Country");
    const us = addPerson(ctx, { displayName: "Sam", jurisdiction: "AZ", consent: true });
    expect(() => addIdentifier(ctx, us.id, { kind: "city", value: "Berlin, Germany" })).toThrow("City, ST");
  });

  test("is written about to companies known to hold people there, and nobody else is written to about them", () => {
    setAutopilot(ctx, true, NOW);
    expect(listCompanies(ctx).some((c) => c.name.startsWith("Deutsche Post"))).toBe(false); // nobody lives there yet
    inGermany();
    syncCompanies(ctx);
    const german = chosenCompanies(ctx, "int-de").map(companyOf);
    expect(german.length).toBeGreaterThan(10);
    for (const c of german) expect(c.places).toContain("int-de");
    expect(german.map((c) => c.name)).toContain("Deutsche Post Direkt GmbH");
    expect(chosenCompanies(ctx, "AZ").map((b) => companyOf(b).name)).not.toContain("Deutsche Post Direkt GmbH");
    expect(listCompanies(ctx).some((c) => c.name.startsWith("Deutsche Post"))).toBe(true);
    // Its letter is in German, under the GDPR. A company in the US gets English.
    const post = chosenCompanies(ctx, "int-de").find((b) => companyOf(b).name.startsWith("Deutsche Post"))!;
    const letter = firstLetterTo(post, "int-de", { company: post.name, fields: { name: "Jane Doe" } });
    expect(letter.text).toContain("Art. 17 Abs. 1 DSGVO");
    const usCompany = chosenCompanies(ctx, "AZ")[0]!;
    expect(firstLetterTo(usCompany, "int-de", { company: "X", fields: { name: "Jane Doe" } }).text).toStartWith(
      "Hello,",
    );
  });

  test("sees only the one-time steps that work where they live", () => {
    const steps = (home: string) =>
      listOnceSteps(ctx, addPerson(ctx, { displayName: "P", jurisdiction: home, consent: true }).id).steps.map(
        (s) => s.id,
      );
    expect(steps("AZ")).toContain("do_not_call");
    expect(steps("int-gb")).not.toContain("do_not_call");
    expect(steps("int-gb")).toContain("ad:kinesso");
    expect(steps("int-de")).not.toContain("ad:kinesso");
  });

  test("isn't searched for on sites that only list people in the US", () => {
    inGermany();
    expect(nextJob(ctx, { kind: "scan" }, NOW).job).toBeNull();
  });
});

test("every place a company names is on the list", () => {
  const codes = new Set(PLACES.map((p) => p.code));
  for (const c of companies as { name: string; places?: string[]; states?: string[] }[]) {
    for (const p of c.places ?? []) expect(codes.has(p)).toBe(true);
    if (c.states?.length === 0) expect(c.places?.length).toBeGreaterThan(0);
  }
});
