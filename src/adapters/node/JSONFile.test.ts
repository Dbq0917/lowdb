import { deepEqual, equal, ok } from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { JSONFile, JSONFileSync } from "./JSONFile.ts";

type Data = { records: { id: number }[] };

function dataFile(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), "lowdb-json-adapter-")), "store.json");
}

function records(count: number): Data {
  return { records: Array.from({ length: count }, (_, index) => ({ id: index + 1 })) };
}

await test("JSONFileSync returns null when missing and round-trips pretty JSON", () => {
  const file = dataFile();
  const adapter = new JSONFileSync<Data>(file);
  equal(adapter.read(), null);

  const data = records(2);
  adapter.write(data);
  deepEqual(adapter.read(), data);
  equal(readFileSync(file, "utf8").startsWith("{\n  "), true);
  equal(existsSync(`${file}.bak`), false);
});

await test("JSONFile async round-trips", async () => {
  const file = dataFile();
  const adapter = new JSONFile<Data>(file);
  const data = records(7);
  await adapter.write(data);
  deepEqual(await adapter.read(), data);
});

await test("JSONFileSync recovers the previous version when the main tail is truncated", () => {
  const file = dataFile();
  const adapter = new JSONFileSync<Data>(file);
  const previous = records(205);
  const current = records(206);
  adapter.write(previous);
  adapter.write(current);

  // Half-written document after a power outage.
  const full = readFileSync(file, "utf8");
  writeFileSync(file, full.slice(0, 120));

  const recovered = adapter.read();
  ok(recovered !== null);
  equal(recovered.records.length, 205);
  deepEqual(JSON.parse(readFileSync(file, "utf8")) as Data, previous);
});

await test("JSONFileSync strips a Windows BOM before JSON.parse", () => {
  const file = dataFile();
  const data = records(3);
  writeFileSync(file, `\uFEFF${JSON.stringify(data, null, 2)}`, "utf8");
  deepEqual(new JSONFileSync<Data>(file).read(), data);
});

await test("JSONFileSync promotes an orphan temp when the main file is missing", () => {
  const file = dataFile();
  const data = records(9);
  writeFileSync(`${file}.tmp`, JSON.stringify(data));
  deepEqual(new JSONFileSync<Data>(file).read(), data);
  equal(existsSync(`${file}.tmp`), false);
  deepEqual(JSON.parse(readFileSync(file, "utf8")) as Data, data);
});
