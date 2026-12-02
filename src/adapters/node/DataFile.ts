// The data-file adapter adds parsing to the text adapter. The parse function is
// also the health check for recovery: a main file whose text cannot be parsed
// is damaged, so TextFile falls back to the previous version in `.bak` or to
// an orphan `.tmp`. A leading BOM is stripped by the text adapter first.

import type { PathLike } from "node:fs";

import { TextFile, TextFileSync } from "./TextFile.ts";

export type DataFileOptions<T> = {
  parse: (text: string) => T;
  stringify: (data: T) => string;
};

function asValidator<T>(parse: (text: string) => T) {
  return (text: string): boolean => {
    try {
      parse(text);
      return true;
    } catch {
      return false;
    }
  };
}

/** Synchronous adapter for a parsed data file (JSON, JSONL, …). */
export class DataFileSync<T> {
  readonly #adapter: TextFileSync;
  readonly #parse: (text: string) => T;
  readonly #stringify: (data: T) => string;

  constructor(filename: PathLike, options: DataFileOptions<T>) {
    this.#adapter = new TextFileSync(filename, { validate: asValidator(options.parse) });
    this.#parse = options.parse;
    this.#stringify = options.stringify;
  }

  /** The parsed data, or null when the file does not exist. Throws when every
   *  copy on disk is unparsable, instead of returning null and letting the
   *  caller overwrite the store with defaults. */
  read(): T | null {
    const text = this.#adapter.read();
    return text === null ? null : this.#parse(text);
  }

  write(data: T): void {
    // The text adapter persists the text atomically with a backup of the
    // previous file and recovers the layout on the next read.
    this.#adapter.write(this.#stringify(data));
  }
}

/** Asynchronous adapter for a parsed data file. */
export class DataFile<T> {
  readonly #adapter: TextFile;
  readonly #parse: (text: string) => T;
  readonly #stringify: (data: T) => string;

  constructor(filename: PathLike, options: DataFileOptions<T>) {
    this.#adapter = new TextFile(filename, { validate: asValidator(options.parse) });
    this.#parse = options.parse;
    this.#stringify = options.stringify;
  }

  async read(): Promise<T | null> {
    const text = await this.#adapter.read();
    return text === null ? null : this.#parse(text);
  }

  write(data: T): Promise<void> {
    return this.#adapter.write(this.#stringify(data));
  }
}
