import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import { open } from "./db.ts";
import { copy, lines, tmp } from "./helper.test.ts";

type Row = { id: number; score: number };
type Data = { rows: Row[]; tags: string[] };

const init: Data = { rows: [{ id: 1, score: 2 }], tags: [] };

await test("an equal-length hand edit of the file is stopped before the next write", () => {
  const file = tmp();
  const db = open<Data>(file, init);

  // Normal index-located increments: an added array element and an added tag
  db.update((draft) => {
    draft.rows.push({ id: 2, score: 3 });
    draft.tags.push("first");
  });
  const trusted = copy(db.data);
  const original = readFileSync(file);

  // An outsider changes one value inside an array element, 2 -> 9. The byte
  // count is exactly the same, so an inode/size-only check sees nothing.
  const from = Buffer.from('"score":2');
  const to = Buffer.from('"score":9');
  const at = original.indexOf(from);
  ok(at !== -1, "the fixture has the array element value 2");
  equal(original.indexOf(from, at + from.length), -1, "the field occurs once");
  const tampered = Buffer.from(original);
  to.copy(tampered, at);
  equal(tampered.length, original.length, "the edit keeps the file length");
  ok(!tampered.equals(original), "the content really changed");
  writeFileSync(file, tampered);
  const onDisk = readFileSync(file);

  // The next update is recognized as tampering before anything is appended:
  // the checksum guard throws, the draft is rolled back, and memory keeps the
  // trusted state instead of drifting toward the edited file.
  throws(
    () => db.update((draft) => void draft.rows.push({ id: 3, score: 7 })),
    /content checksum \(sha256\) no longer matches/,
  );
  deepEqual(db.data, trusted, "memory stays the state this db wrote");
  deepEqual(readFileSync(file), onDisk, "the refused write leaves the file untouched");

  // The guard stays armed: another update is refused too, and its change is
  // rolled back as well.
  throws(() => db.update((draft) => void draft.tags.push("second")), /content checksum/);
  deepEqual(db.data.tags, ["first"]);

  // Closing releases the file; the best-effort compaction must not rewrite
  // the tampered bytes either (its own pre-write check refuses it).
  db.close();
  deepEqual(readFileSync(file), onDisk);

  // The ordinary flow is unchanged: continuous index-based writes compact on
  // close and replay exactly on restart, with the array indices aligned.
  const healthy = tmp();
  const again = open<Data>(healthy, init);
  again.update((draft) => {
    draft.rows.push({ id: 2, score: 3 });
    (draft.rows[0] as Row).score = 5;
    draft.tags.push("a", "b");
  });
  const expected = copy(again.data);
  again.close();
  deepEqual(lines(healthy), [expected], "close leaves the compacted data line");

  const reopened = open<Data>(healthy, init);
  deepEqual(reopened.data, expected);
  equal(reopened.data.rows[0]?.score, 5, "the index replace replayed at /rows/0");
  equal(reopened.data.rows[1]?.id, 2, "the index add replayed at /rows/1");
  deepEqual(reopened.data.tags, ["a", "b"]);
  reopened.close();
});
