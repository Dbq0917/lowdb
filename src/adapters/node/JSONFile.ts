// The JSON adapter: a DataFile whose parse/stringify are JSON. Reads go through
// the text adapter's recovery, so a truncated main falls back to the `.bak`
// previous version, an orphan `.tmp` is promoted, and a Windows BOM is stripped
// before JSON.parse. Writes are temp + rename with a backup of the old file.

import type { PathLike } from "node:fs";

import { DataFile, DataFileSync } from "./DataFile.ts";

function jsonOptions<T>() {
  return {
    parse: (text: string): T => JSON.parse(text) as T,
    stringify: (data: T): string => JSON.stringify(data, null, 2),
  };
}

/** Asynchronous JSON file adapter. */
export class JSONFile<T> extends DataFile<T> {
  constructor(filename: PathLike) {
    super(filename, jsonOptions<T>());
  }
}

/** Synchronous JSON file adapter. */
export class JSONFileSync<T> extends DataFileSync<T> {
  constructor(filename: PathLike) {
    super(filename, jsonOptions<T>());
  }
}
