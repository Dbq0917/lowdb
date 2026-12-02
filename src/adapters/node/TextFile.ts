// The text adapter owns the file: it knows nothing of the data format.
//
// A store that keeps its data in one JSON file loses everything when a write is
// interrupted: the old code truncated the main file in place, so a power cut
// left a half-written document that failed to parse, and the next start fell
// back to defaults and overwrote the remains. This adapter makes every write
// safe and every read repairable:
//
// - write: the full new text goes to `<file>.tmp`, is forced to disk, the
//   previous main is copied to `<file>.bak`, then the temp is renamed over the
//   main. The main stays intact until the rename.
// - read: a leading UTF-8 BOM (added by Windows Notepad) is stripped first;
//   when a `validate` check (for example JSON.parse) rejects the main, the
//   previous version in `<file>.bak` is restored; when only an orphan temp
//   file remains, it is promoted to the main.
// - a healthy main is returned as is and never rewritten: an old backup or
//   temp can only take over when the main is missing or invalid.

import type { PathLike } from "node:fs";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

/** The UTF-8 byte order mark, as it appears at the start of a decoded text. */
export const BOM = "\uFEFF";

export const TEMP_SUFFIX = ".tmp";
export const BACKUP_SUFFIX = ".bak";

/** A check that decides whether candidate text is usable data. */
export type TextValidator = (text: string) => boolean;

export type RecoverySource = "main" | "backup" | "temp";

export type RecoveredText = {
  text: string;
  source: RecoverySource;
  /** The candidate file the text was read from. */
  file: string;
};

export type TextAdapterOptions = {
  /**
   * Called with BOM-stripped candidate text. Return false (or throw) when the
   * text is not valid data, so recovery can fall back to a backup or temp.
   * Without it every readable file is considered good (plain text contract).
   */
  validate?: TextValidator;
};

function code(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code;
}

/** Removes a single leading UTF-8 BOM. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** The backup holding the previous good version of the main file. */
export function backupFile(filename: string): string {
  return `${filename}${BACKUP_SUFFIX}`;
}

/**
 * Temp files a crashed write may have left. The first is what this adapter
 * writes; the dot-prefixed name is the convention of the older TextFileSync.
 */
export function tempFiles(filename: string): string[] {
  const directory = path.dirname(filename);
  const base = path.basename(filename);
  return [`${filename}${TEMP_SUFFIX}`, path.join(directory, `.${base}${TEMP_SUFFIX}`)];
}

function fsyncFile(filename: string): void {
  try {
    const fd = openSync(filename, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Best effort: durability is nice to have, the rename is the atomic step.
  }
}

// Makes a rename durable. Not possible (and not needed) on Windows.
function fsyncDirectory(directory: string): void {
  fsyncFile(directory);
}

// rename() is atomic on one filesystem and replaces the destination on POSIX.
// On Windows it can refuse an existing destination; copy + remove is the
// portable fallback (same directory, so no cross-device issue here).
function renameReplace(source: string, destination: string): void {
  try {
    renameSync(source, destination);
  } catch (e) {
    const reason = code(e);
    if (
      reason === "EXDEV" ||
      reason === "EPERM" ||
      reason === "EEXIST" ||
      reason === "ENOTEMPTY" ||
      reason === "EACCES"
    ) {
      copyFileSync(source, destination);
      fsyncFile(destination);
      rmSync(source, { force: true });
      return;
    }
    throw e;
  }
}

/**
 * Writes `buffer` to the temp file, optionally copies the current main to the
 * backup, then atomically swaps the temp into the main name.
 */
export function atomicWriteText(
  filename: string,
  buffer: Buffer,
  options: { rotateBackup?: boolean } = {},
): void {
  const rotateBackup = options.rotateBackup ?? true;
  const temp = `${filename}${TEMP_SUFFIX}`;

  // 1. Write the whole new content next to the target, and force it to disk.
  writeFileSync(temp, buffer, { flush: true });

  try {
    // 2. Keep the version currently on disk as the previous one. It is copied
    //    before the swap, so a crash here leaves the main untouched.
    if (rotateBackup && existsSync(filename)) {
      copyFileSync(filename, backupFile(filename));
      fsyncFile(backupFile(filename));
    }

    // 3. Swap. The main file is intact until the rename succeeds.
    renameReplace(temp, filename);
    fsyncDirectory(path.dirname(filename));
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
}

function readCandidate(candidate: string): string | undefined {
  try {
    return stripBom(readFileSync(candidate, "utf8"));
  } catch (e) {
    if (code(e) === "ENOENT") return undefined;
    throw e;
  }
}

function candidateUsable(text: string, validate: TextValidator | undefined): boolean {
  if (validate === undefined) return true;
  try {
    return validate(text) === true;
  } catch {
    return false;
  }
}

// Restores the main from the chosen recovered candidate. Called only when the
// main itself was not the good candidate, so a healthy main is never rewritten.
function repairMain(
  filename: string,
  source: Exclude<RecoverySource, "main">,
  candidate: string,
  text: string,
): void {
  if (source === "temp") {
    // Promote the orphan temp. Committing the (BOM-stripped) text through the
    // atomic path also consumes the standard temp name; remove the candidate
    // when it used the legacy dot-prefixed name.
    atomicWriteText(filename, Buffer.from(text, "utf8"), { rotateBackup: false });
    rmSync(candidate, { force: true });
    return;
  }

  // Restore the previous version over the damaged main. The backup itself is
  // the good copy, so it must not be rotated over.
  atomicWriteText(filename, Buffer.from(text, "utf8"), { rotateBackup: false });
}

/**
 * Reads the best usable text for `filename`, repairing the file layout along
 * the way. Candidate order is main, backup, then orphan temp files.
 *
 * Returns null when no data file exists at all. Throws when files exist but
 * every candidate is invalid: silently returning null would let the caller
 * initialise defaults and overwrite the last recoverable data.
 */
export function recoverText(filename: string, validate?: TextValidator): RecoveredText | null {
  const candidates: { source: RecoverySource; path: string }[] = [
    { source: "main", path: filename },
    { source: "backup", path: backupFile(filename) },
    ...tempFiles(filename).map((candidatePath) => ({
      source: "temp" as RecoverySource,
      path: candidatePath,
    })),
  ];

  let sawFile = false;
  const rejected: string[] = [];

  for (const candidate of candidates) {
    if (!existsSync(candidate.path)) continue;
    sawFile = true;

    const text = readCandidate(candidate.path);
    if (text === undefined) continue;

    if (!candidateUsable(text, validate)) {
      rejected.push(`${candidate.source} (${candidate.path})`);
      continue;
    }

    if (candidate.source !== "main") {
      repairMain(filename, candidate.source, candidate.path, text);
    }
    return { text, source: candidate.source, file: candidate.path };
  }

  if (!sawFile) return null;
  throw new Error(
    `lowdb: ${filename} is corrupt and no usable backup or temp file was found` +
      `; rejected candidates: ${rejected.join(", ")}. Fix the file by hand or restore a copy.`,
  );
}

function toFilename(filename: PathLike): string {
  return typeof filename === "string" ? filename : filename.toString();
}

/** Synchronous text adapter with atomic writes and automatic recovery. */
export class TextFileSync {
  readonly #filename: string;
  readonly #validate: TextValidator | undefined;

  constructor(filename: PathLike, options: TextAdapterOptions = {}) {
    this.#filename = toFilename(filename);
    this.#validate = options.validate;
  }

  /**
   * The recovered text with any leading BOM removed, or null when the file
   * does not exist. Pass a validator to enable main → backup → temp recovery
   * for data formats such as JSON.
   */
  read(validate?: TextValidator): string | null {
    return recoverText(this.#filename, validate ?? this.#validate)?.text ?? null;
  }

  /** Writes the text via temp + rename, keeping the previous main as `.bak`. */
  write(text: string): void {
    atomicWriteText(this.#filename, Buffer.from(text, "utf8"));
  }
}

/**
 * Asynchronous text adapter. The fs work is the same synchronous, atomic
 * engine as {@link TextFileSync}; writes are chained per instance so concurrent
 * calls land in issue order and the last write wins.
 */
export class TextFile {
  readonly #filename: string;
  readonly #validate: TextValidator | undefined;
  #chain: Promise<void> = Promise.resolve();

  constructor(filename: PathLike, options: TextAdapterOptions = {}) {
    this.#filename = toFilename(filename);
    this.#validate = options.validate;
  }

  async read(validate?: TextValidator): Promise<string | null> {
    return recoverText(this.#filename, validate ?? this.#validate)?.text ?? null;
  }

  write(text: string): Promise<void> {
    const write = this.#chain.then(() => {
      atomicWriteText(this.#filename, Buffer.from(text, "utf8"));
    });
    // A failed write must not poison the chain for later writes; the caller
    // still receives the rejection for this call.
    this.#chain = write.catch(() => undefined);
    return write;
  }
}
