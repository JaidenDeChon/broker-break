import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { dbFile } from "../src/config";
import { initialize, openContext } from "../src/context";
import { openDb } from "../src/db";
import { addPerson, getPerson } from "../src/people";
import { databaseKey, generateKey, sodiumReady } from "../src/vault";
import { tempPaths } from "./helpers";

let paths: ReturnType<typeof tempPaths>;
afterEach(() => paths?.cleanup());

describe("encrypted database", () => {
  test("the file and its WAL hold no plaintext, not even the SQLite header", async () => {
    paths = tempPaths();
    await initialize(paths, { actor: "test" });
    const ctx = await openContext(paths, "test");
    addPerson(ctx, { displayName: "Jane", jurisdiction: "AZ", consent: true });
    const file = readFileSync(dbFile(paths)).toString("latin1");
    const wal = readFileSync(`${dbFile(paths)}-wal`).toString("latin1");
    expect(file.startsWith("SQLite format 3")).toBe(false);
    for (const text of [file, wal]) {
      expect(text).not.toContain("CREATE TABLE");
      expect(text).not.toContain("person.add");
      expect(text).not.toContain("identifier");
    }
  });

  test("plain SQLite can't read it", async () => {
    paths = tempPaths();
    await initialize(paths, { actor: "test" });
    const plain = new Database(dbFile(paths));
    expect(() => plain.prepare("SELECT * FROM sqlite_master").all()).toThrow(/not a database/);
    plain.close();
  });

  test("a wrong key is refused with a clear error", async () => {
    await sodiumReady;
    paths = tempPaths();
    await initialize(paths, { actor: "test" });
    expect(() => openDb(dbFile(paths), databaseKey(generateKey()))).toThrow(/can't be opened with this vault key/);
  });

  test("a plaintext database from before encryption is encrypted in place", async () => {
    await sodiumReady;
    paths = tempPaths();
    const key = generateKey();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(paths.dataDir, { recursive: true });
    const plain = new Database(dbFile(paths));
    plain.exec("CREATE TABLE legacy(a TEXT); INSERT INTO legacy VALUES ('kept');");
    plain.close();
    expect(readFileSync(dbFile(paths)).toString("latin1").startsWith("SQLite format 3")).toBe(true);

    const db = openDb(dbFile(paths), databaseKey(key));
    expect(db.$client.prepare("SELECT a FROM legacy").get()).toEqual({ a: "kept" });
    db.$client.close();
    expect(readFileSync(dbFile(paths)).toString("latin1").startsWith("SQLite format 3")).toBe(false);
  });

  test("field encryption still applies inside the encrypted file", async () => {
    paths = tempPaths();
    await initialize(paths, { actor: "test" });
    const ctx = await openContext(paths, "test");
    const p = addPerson(ctx, {
      displayName: "Jane",
      jurisdiction: "AZ",
      consent: true,
      identifiers: [{ kind: "email", value: "j@example.com" }],
    });
    const row = ctx.db.$client.prepare("SELECT value_sealed FROM identifier").get() as { value_sealed: string };
    expect(row.value_sealed).toStartWith("v1.");
    expect(getPerson(ctx, p.id, { reveal: true }).identifiers[0]?.value).toBe("j@example.com");
  });
});
