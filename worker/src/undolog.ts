// The UNDO LOG as a Durable Object (SQLite-backed). Why not KV: KV can show old data for up to about a minute, so
// "undo the last write" sometimes said "nothing to undo" straight after a write. A Durable Object is strongly consistent:
// what was saved a moment ago is always found.
//
// One instance holds the whole log (env.UNDO_LOG.idFromName("undo")). Its methods are called directly from the Worker (RPC).
// Table undo(key, time, entry, expires): `entry` is the JSON of an UndoEntry (see writes.ts); `expires` is a Unix time in
// milliseconds, 30 days after the entry was last saved. Expired rows are removed on every put.
// Works on the Workers Free plan (SQLite-backed Durable Objects are included there).
import { DurableObject } from "cloudflare:workers";
import type { UndoEntry, UndoLogApi } from "./writes";

const TTL_MS = 30 * 24 * 60 * 60 * 1000;

export class UndoLog extends DurableObject implements UndoLogApi {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS undo (key TEXT PRIMARY KEY, time TEXT, entry TEXT, expires INTEGER)");
  }

  // Save (or replace) one entry, and clear out the expired ones.
  async put(key: string, entry: UndoEntry): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM undo WHERE expires < ?", Date.now());
    sql.exec("INSERT OR REPLACE INTO undo (key, time, entry, expires) VALUES (?, ?, ?, ?)", key, entry.time, JSON.stringify(entry), Date.now() + TTL_MS);
  }

  async get(key: string): Promise<UndoEntry | null> {
    const row = this.ctx.storage.sql.exec("SELECT entry FROM undo WHERE key = ? AND expires >= ?", key, Date.now()).toArray()[0];
    return row ? (JSON.parse(String(row.entry)) as UndoEntry) : null;
  }

  // Replace an existing entry (add result ids, or mark it undone). Does nothing if the entry is gone. Keeps the original expiry.
  async update(key: string, entry: UndoEntry): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE undo SET entry = ? WHERE key = ?", JSON.stringify(entry), key);
  }

  async delete(key: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM undo WHERE key = ?", key);
  }

  // Newest first. Keys start with the 24-character ISO time; two writes in the SAME millisecond are then ordered by
  // insertion (SQLite's rowid), never by the key's random suffix, so undo always takes the one written last.
  // update() uses UPDATE, which keeps the rowid, so marking an entry undone or adding its ids never makes it "newer".
  // Skips expired and already-undone entries.
  async latest(limit: number): Promise<{ key: string; entry: UndoEntry }[]> {
    const rows = this.ctx.storage.sql.exec(
      "SELECT key, entry FROM undo WHERE expires >= ? ORDER BY substr(key, 1, 24) DESC, rowid DESC", Date.now(),
    ).toArray();
    const out: { key: string; entry: UndoEntry }[] = [];
    for (const r of rows) {
      if (out.length >= limit) break;
      try {
        const entry = JSON.parse(String(r.entry)) as UndoEntry;
        if (!entry.undone_at) out.push({ key: String(r.key), entry });
      } catch { /* skip a damaged entry */ }
    }
    return out;
  }
}
