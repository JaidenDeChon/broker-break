import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, renameSync } from "node:fs";
import { recentEvents } from "../src/audit";
import { dbFile } from "../src/config";
import { initialize, openContext } from "../src/context";
import { ENABLED_JURISDICTIONS, JURISDICTIONS, PRIVACY_LAWS } from "../src/jurisdictions";
import {
  addIdentifier,
  addPerson,
  editPerson,
  getPerson,
  listPeople,
  removeIdentifier,
  removePerson,
} from "../src/people";
import { status } from "../src/status";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
afterEach(() => paths?.cleanup());

async function setup() {
  paths = tempPaths();
  const init = await initialize(paths, { actor: "test" });
  return { init, ctx: await openContext(paths, "test") };
}

describe("init", () => {
  test("creates a key and shows the recovery code only once", async () => {
    const { init } = await setup();
    expect(init.keyCreated).toBe(true);
    expect(init.recoveryCode).toBeString();
    const again = await initialize(paths, { actor: "test" });
    expect(again.keyCreated).toBe(false);
    expect(again.recoveryCode).toBeUndefined();
    const shown = await initialize(paths, { actor: "test", showRecoveryCode: true });
    expect(shown.recoveryCode).toBe(init.recoveryCode!);
  });

  test("recovers a lost key file from the recovery code", async () => {
    const { init, ctx } = await setup();
    const p = addPerson(ctx, {
      displayName: "Jane",
      jurisdiction: "AZ",
      consent: true,
      identifiers: [{ kind: "email", value: "j@example.com" }],
    });
    renameSync(paths.keyFile, `${paths.keyFile}.lost`);
    await expect(openContext(paths, "test")).rejects.toThrow(/No vault key/);
    await initialize(paths, { actor: "test", recoveryCode: init.recoveryCode! });
    const back = await openContext(paths, "test");
    expect(getPerson(back, p.id, { reveal: true }).identifiers[0]?.value).toBe("j@example.com");
  });

  test("refuses a recovery code for a different vault without touching the key file", async () => {
    await setup();
    const other = tempPaths();
    const otherInit = await initialize(other, { actor: "test" });
    other.cleanup();
    renameSync(paths.keyFile, `${paths.keyFile}.lost`);
    await expect(initialize(paths, { actor: "test", recoveryCode: otherInit.recoveryCode! })).rejects.toThrow(
      /can't be opened with this vault key/,
    );
    expect(() => readFileSync(paths.keyFile)).toThrow();
  });
});

describe("people", () => {
  test("stores identifiers encrypted and reveals them only on request", async () => {
    const { ctx } = await setup();
    const p = addPerson(ctx, {
      displayName: "Jane",
      jurisdiction: "arizona",
      consent: true,
      identifiers: [
        { kind: "email", value: "Jane@Example.com" },
        { kind: "phone", value: "(602) 555-0100" },
        { kind: "address", value: "1 Old Rd, Tempe AZ", current: false },
      ],
    });
    expect(p.jurisdiction).toBe("AZ");
    expect(p.active).toBe(true);
    expect(p.identifiers.every((i) => i.value === undefined)).toBe(true);

    const raw =
      readFileSync(dbFile(paths)).toString("latin1") + readFileSync(`${dbFile(paths)}-wal`).toString("latin1");
    expect(raw).not.toContain("jane@example.com");
    expect(raw).not.toContain("5550100");
    expect(raw).not.toContain("Old Rd");

    const shown = getPerson(ctx, p.id, { reveal: true });
    expect(shown.identifiers.map((i) => i.value)).toEqual(["jane@example.com", "+16025550100", "1 Old Rd, Tempe AZ"]);
    expect(recentEvents(ctx.db).some((e) => e.action === "person.reveal" && e.entityId === p.id)).toBe(true);
  });

  test("the audit log never holds identifier values", async () => {
    const { ctx } = await setup();
    const p = addPerson(ctx, {
      displayName: "Jane",
      jurisdiction: "AZ",
      consent: true,
      identifiers: [{ kind: "email", value: "secret@example.com" }],
    });
    getPerson(ctx, p.id, { reveal: true });
    expect(JSON.stringify(recentEvents(ctx.db))).not.toContain("secret@example.com");
  });

  test("Arizona and the states with a privacy law are enabled", async () => {
    const { ctx } = await setup();
    expect(addPerson(ctx, { displayName: "X", jurisdiction: "california", consent: true }).jurisdiction).toBe("CA");
    expect(addPerson(ctx, { displayName: "X", jurisdiction: "TX", consent: true }).jurisdiction).toBe("TX");
    expect(() => addPerson(ctx, { displayName: "X", jurisdiction: "NY", consent: true })).toThrow(
      /New York isn't supported yet\. This version supports AZ, CA, CO, /,
    );
    for (const [code, law] of Object.entries(PRIVACY_LAWS)) {
      expect(ENABLED_JURISDICTIONS.has(code as never)).toBe(true);
      const state = JURISDICTIONS[code as keyof typeof JURISDICTIONS];
      expect(law!.reason).toMatch(
        code === "CA" ? /^I'm a California resident\./ : new RegExp(`^I live in ${state}\\.`),
      );
    }
    expect(Object.keys(PRIVACY_LAWS)).toHaveLength(19);
    expect(() => addPerson(ctx, { displayName: "X", jurisdiction: "Narnia", consent: true })).toThrow(/not a US state/);
  });

  test("a person without consent stays inactive and can't be activated", async () => {
    const { ctx } = await setup();
    const p = addPerson(ctx, { displayName: "Sam", jurisdiction: "AZ", consent: false });
    expect(p.active).toBe(false);
    expect(() => editPerson(ctx, p.id, { active: true })).toThrow(/consent/);
    const consented = editPerson(ctx, p.id, { consent: true });
    expect(consented.active).toBe(true);
    expect(consented.consentGivenAt).toBeString();
    const withdrawn = editPerson(ctx, p.id, { consent: false });
    expect(withdrawn.active).toBe(false);
    expect(withdrawn.consentGivenAt).toBeNull();
  });

  test("rejects malformed identifiers", async () => {
    const { ctx } = await setup();
    const base = { displayName: "X", jurisdiction: "AZ", consent: true };
    expect(() => addPerson(ctx, { ...base, identifiers: [{ kind: "email", value: "nope" }] })).toThrow(/email/);
    expect(() => addPerson(ctx, { ...base, identifiers: [{ kind: "phone", value: "123" }] })).toThrow(/10 digits/);
    expect(() => addPerson(ctx, { ...base, identifiers: [{ kind: "dob", value: "01/02/1990" }] })).toThrow(
      /YYYY-MM-DD/,
    );
  });

  test("adds and removes identifiers, and removing a person removes everything", async () => {
    const { ctx } = await setup();
    const p = addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true });
    const idf = addIdentifier(ctx, p.id, { kind: "alias", value: "Janie" });
    expect(listPeople(ctx)[0]?.identifierCounts).toEqual({ alias: 1 });
    removeIdentifier(ctx, p.id, idf.id);
    expect(listPeople(ctx)[0]?.identifierCounts).toEqual({});
    addIdentifier(ctx, p.id, { kind: "email", value: "j@example.com" });
    removePerson(ctx, p.id);
    expect(listPeople(ctx)).toEqual([]);
    expect(status(ctx).people).toEqual({ active: 0, inactive: 0 });
  });
});
