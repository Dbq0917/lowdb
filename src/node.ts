// Node-specific file adapters with crash-safe writes and automatic recovery.
// The main package entry (./index.ts) stays the JSONL `open` API; this module
// exposes the classic text/data/JSON file adapters for plain JSON documents.
export * from "./adapters/node/index.ts";
