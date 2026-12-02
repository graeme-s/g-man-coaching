// A fake of the UndoLog Durable Object (src/undolog.ts) for tests. It behaves like the real one: every call sees every earlier
// call at once (strongly consistent), `latest` is newest first and skips undone and expired entries, and put() clears expired rows.
// The same object serves as the namespace (env.UNDO_LOG) and as its stub, so tests can look inside it:
//   .store  key -> the entry as JSON text      .puts  number of put() and update() calls (the log writes)
//   .clock  returns "now" in ms; a test moves it forward to check the 30 day expiry
import type { UndoEntry } from "../src/writes";

const TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function fakeUndoLog() {
  const store = new Map<string, string>();
  const expires = new Map<string, number>();
  const log = {
    puts: 0,
    clock: () => Date.now(),
    store,
    expires,
    idFromName: (_name: string) => "undo-id",
    get(_id?: unknown) { return log; },
    async put(key: string, entry: UndoEntry | string) {
      log.puts++;
      for (const [k, e] of expires) if (e < log.clock()) { store.delete(k); expires.delete(k); }
      store.set(key, typeof entry === "string" ? entry : JSON.stringify(entry));
      expires.set(key, log.clock() + TTL_MS);
    },
    async update(key: string, entry: UndoEntry) {
      log.puts++;
      if (store.has(key)) store.set(key, JSON.stringify(entry));
    },
    async delete(key: string) { store.delete(key); expires.delete(key); },
    async getEntry(key: string): Promise<UndoEntry | null> {
      const raw = store.get(key);
      return raw && (expires.get(key) ?? Infinity) >= log.clock() ? JSON.parse(raw) : null;
    },
    async latest(limit: number) {
      const out: { key: string; entry: UndoEntry }[] = [];
      // Same order as the real one: the ISO time at the start of the key, newest first; same millisecond -> last inserted first.
      // (A Map keeps insertion order, and update() replaces a value in place, so its position is kept like SQLite's rowid.)
      const keys = [...store.keys()];
      const ordered = keys.map((k, i) => ({ k, i })).sort((a, b) =>
        a.k.slice(0, 24) === b.k.slice(0, 24) ? b.i - a.i : a.k.slice(0, 24) < b.k.slice(0, 24) ? 1 : -1).map((x) => x.k);
      for (const key of ordered) {
        if ((expires.get(key) ?? Infinity) < log.clock()) continue;
        const entry = JSON.parse(store.get(key)!) as UndoEntry;
        if (!entry.undone_at) out.push({ key, entry });
        if (out.length >= limit) break;
      }
      return out;
    },
  };
  return log;
}
