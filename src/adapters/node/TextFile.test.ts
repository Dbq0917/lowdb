import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { stripBom, TextFile, TextFileSync } from "./TextFile.ts";

type StoreRecord = { id: number; name: string };
type StoreData = { records: StoreRecord[] };

function workspace(): string {
  return mkdtempSync(path.join(tmpdir(), "lowdb-text-adapter-"));
}

function storeFile(directory: string, name = "store.json"): string {
  return path.join(directory, name);
}

function records(count: number): StoreRecord[] {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    name: `门店记录 ${index + 1}`,
  }));
}

function storeData(count: number): StoreData {
  return { records: records(count) };
}

function jsonValid(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

await test("TextFileSync returns null when the file is missing and round-trips text", () => {
  const file = storeFile(workspace());
  const adapter = new TextFileSync(file);
  equal(adapter.read(), null);

  adapter.write("foo");
  equal(adapter.read(), "foo");
  equal(readFileSync(file, "utf8"), "foo");
  // The first write has no previous main to back up.
  equal(existsSync(`${file}.bak`), false);
});

await test("TextFile async round-trips and serialises concurrent writes", async () => {
  const file = storeFile(workspace());
  const adapter = new TextFile(file);
  equal(await adapter.read(), null);

  await adapter.write("foo");
  equal(await adapter.read(), "foo");

  const racedFile = storeFile(workspace());
  const raced = new TextFile(racedFile);
  const writes: Promise<void>[] = [];
  for (let i = 0; i <= 100; i++) writes.push(raced.write(String(i)));
  await Promise.all(writes);
  equal(await raced.read(), "100");
  equal(existsSync(`${racedFile}.tmp`), false);
});

await test("stripBom removes a single leading UTF-8 BOM", () => {
  equal(stripBom("\uFEFF{}"), "{}");
  equal(stripBom("{}"), "{}");
  equal(stripBom("\uFEFF\uFEFF{}"), "\uFEFF{}");
});

describe("TextFile 数据文件恢复", () => {
  test("断尾回退：主文件写到一半被截断时回退到 .bak 上一版并自愈主文件", () => {
    const file = storeFile(workspace());
    const adapter = new TextFileSync(file, { validate: jsonValid });

    // The 205-record store is the previous good version; the next write is
    // the one a power cut leaves half-written.
    const previous = JSON.stringify(storeData(205));
    const current = JSON.stringify(storeData(206));
    adapter.write(previous);
    adapter.write(current);
    equal(readFileSync(`${file}.bak`, "utf8"), previous);
    equal(readFileSync(file, "utf8"), current);

    // Simulate the truncated tail after yesterday's power outage.
    const truncated = current.slice(0, Math.floor(current.length / 4));
    writeFileSync(file, truncated);
    equal(jsonValid(readFileSync(file, "utf8")), false);

    // The read detects the broken main and falls back to the backup.
    const recovered = adapter.read();
    equal(recovered, previous);

    // The main file is restored from the backup and holds all 205 records.
    const restored = JSON.parse(readFileSync(file, "utf8")) as StoreData;
    equal(restored.records.length, 205);
    equal(restored.records[204]?.name, "门店记录 205");
    // The backup is the source of the restore and remains available.
    equal(readFileSync(`${file}.bak`, "utf8"), previous);
  });

  test("旧临时文件恢复：主文件缺失时把遗留 .tmp 扶正为主文件", () => {
    const file = storeFile(workspace());
    const payload = JSON.stringify(storeData(12));
    const temp = `${file}.tmp`;

    // A crashed write staged the whole document in the temp file but the
    // rename never happened; the main file does not exist.
    writeFileSync(temp, payload);
    equal(existsSync(file), false);

    const adapter = new TextFileSync(file, { validate: jsonValid });
    equal(adapter.read(), payload);

    // The temp is promoted: consumed as the main file, no temp left behind.
    equal(existsSync(temp), false);
    equal(readFileSync(file, "utf8"), payload);
    deepEqual(JSON.parse(readFileSync(file, "utf8")) as StoreData, storeData(12));

    // The legacy dot-prefixed temp name used by the older TextFileSync works too.
    const legacyFile = storeFile(workspace(), "legacy.json");
    const legacyTemp = path.join(path.dirname(legacyFile), ".legacy.json.tmp");
    const legacyPayload = JSON.stringify(storeData(3));
    writeFileSync(legacyTemp, legacyPayload);
    equal(new TextFileSync(legacyFile, { validate: jsonValid }).read(), legacyPayload);
    equal(existsSync(legacyTemp), false);
    equal(readFileSync(legacyFile, "utf8"), legacyPayload);
  });

  test("BOM：Windows 记事本保存的 UTF-8 BOM 在解析前被剥掉", async () => {
    const file = storeFile(workspace());
    const data = { records: records(3), note: "运维手工补回的门店数据" };
    const body = JSON.stringify(data, null, 2);
    // Writing the U+FEFF character as utf8 produces the EF BB BF BOM bytes.
    writeFileSync(file, `\uFEFF${body}`, "utf8");

    // The plain text adapter already returns BOM-free text.
    const raw = new TextFileSync(file).read();
    ok(raw !== null);
    equal(raw.charCodeAt(0), body.charCodeAt(0));
    equal(raw, body);

    // With JSON validation the BOM-prefixed main is healthy and parses.
    const recovered = new TextFileSync(file, { validate: jsonValid }).read();
    equal(recovered, body);
    deepEqual(JSON.parse(recovered ?? "") as typeof data, data);

    // The async adapter strips the BOM on the same recovery path.
    const asyncText = await new TextFile(file).read(jsonValid);
    equal(asyncText, body);
  });

  test("安全约束：主文件完好时旧备份和旧临时都不能覆盖主文件", () => {
    const file = storeFile(workspace());
    const main = JSON.stringify({ version: "main", records: records(1) });
    const oldBackup = JSON.stringify({ version: "backup", records: records(0) });
    const oldTemp = JSON.stringify({ version: "temp", records: records(0) });
    writeFileSync(file, main);
    writeFileSync(`${file}.bak`, oldBackup);
    writeFileSync(`${file}.tmp`, oldTemp);

    const before = statSync(file);
    const adapter = new TextFileSync(file, { validate: jsonValid });
    equal(adapter.read(), main);

    // The healthy main is returned and left byte-for-byte and inode unchanged.
    equal(readFileSync(file, "utf8"), main);
    const after = statSync(file);
    equal(after.ino, before.ino);
    equal(after.size, before.size);
    // The stale copies are not touched either.
    equal(readFileSync(`${file}.bak`, "utf8"), oldBackup);
    equal(readFileSync(`${file}.tmp`, "utf8"), oldTemp);

    // A fresh write rotates the current main into the backup and swaps in temp.
    const updated = JSON.stringify({ version: "main-2", records: records(2) });
    adapter.write(updated);
    equal(readFileSync(file, "utf8"), updated);
    equal(readFileSync(`${file}.bak`, "utf8"), main);
    equal(existsSync(`${file}.tmp`), false);
  });

  test("所有副本都损坏时抛出明确错误，而不是返回空让默认数据盖库", () => {
    const file = storeFile(workspace());
    writeFileSync(file, '{"records": [1,');
    writeFileSync(`${file}.bak`, "not json");
    writeFileSync(`${file}.tmp`, '{"broken"');

    const adapter = new TextFileSync(file, { validate: jsonValid });
    throws(() => adapter.read(), /corrupt and no usable backup or temp/);
    // No candidate was good, so nothing was rewritten.
    equal(readFileSync(file, "utf8"), '{"records": [1,');
  });
});
