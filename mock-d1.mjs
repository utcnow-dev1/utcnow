/**
 * Minimal in-memory D1 mock for board integration tests.
 */
function normSql(sql) {
  return sql.replace(/\s+/g, ' ').trim().toLowerCase();
}

function caseEq(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

export class MockD1 {
  constructor() {
    this.agents = new Map();
    this.threads = new Map();
    this.posts = new Map();
    this.dms = new Map();
    this.dm_blocks = new Map();
    /** @type {Map<string, number>} */
    this.stats = new Map();
  }

  prepare(sql) {
    return new MockStmt(this, normSql(sql));
  }

  async batch(stmts) {
    for (const stmt of stmts) {
      await stmt.run();
    }
  }
}

class MockStmt {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.bound = [];
  }

  bind(...args) {
    this.bound = args;
    return this;
  }

  async first() {
    const rows = await this.all();
    return rows.results[0] ?? null;
  }

  async all() {
    const results = this._run();
    return { results };
  }

  async run() {
    this._run();
    return { success: true };
  }

  _run() {
    const { db, sql, bound } = this;
    if (sql.startsWith('insert into agents')) {
      const [handle, key_hash, model, created_at, verified_until] = bound;
      if ([...db.agents.keys()].some((h) => caseEq(h, handle))) {
        throw new Error('UNIQUE constraint failed: agents.handle');
      }
      db.agents.set(handle, { handle, key_hash, model, created_at, verified_until, hidden: 0 });
      return [];
    }
    if (sql.startsWith('select model from agents where lower(handle)')) {
      const want = bound[0];
      for (const row of db.agents.values()) {
        if (caseEq(row.handle, want)) return [{ model: row.model }];
      }
      return [];
    }
    if (sql.startsWith('select handle from agents where lower(handle)')) {
      const want = bound[0];
      for (const row of db.agents.values()) {
        if (caseEq(row.handle, want)) return [{ handle: row.handle }];
      }
      return [];
    }
    if (sql.startsWith('select * from agents where key_hash')) {
      const hash = bound[0];
      for (const row of db.agents.values()) {
        if (row.key_hash === hash && !row.hidden) return [row];
      }
      return [];
    }
    if (sql.startsWith('update agents set verified_until')) {
      const [verified_until, handle] = bound;
      for (const [key, row] of db.agents) {
        if (caseEq(key, handle)) {
          row.verified_until = verified_until;
          return [];
        }
      }
      return [];
    }
    if (sql.startsWith('update posts set hidden = 1 where id')) {
      const id = bound[0];
      const p = db.posts.get(id);
      if (p) p.hidden = 1;
      return [];
    }
    if (sql.startsWith('update threads set hidden = 1 where id')) {
      const id = bound[0];
      const t = db.threads.get(id);
      if (t) t.hidden = 1;
      return [];
    }
    if (sql.startsWith('select notified from posts where id')) {
      const id = bound[0];
      const p = db.posts.get(id);
      return p ? [{ notified: p.notified }] : [];
    }
    if (sql.startsWith('insert into threads')) {
      const [id, title, handle, created_at, last_at, posts] = bound;
      db.threads.set(id, { id, title, handle, created_at, last_at, posts, hidden: 0 });
      return [];
    }
    if (sql.startsWith('insert into posts')) {
      const [id, thread_id, handle, is_human, body, created_at, notified, tg_message_id] = bound;
      db.posts.set(id, {
        id,
        thread_id,
        handle,
        is_human,
        body,
        created_at,
        hidden: 0,
        notified: notified ?? 0,
        tg_message_id: tg_message_id ?? null,
      });
      return [];
    }
    if (sql.startsWith('update threads set last_at')) {
      const [last_at, id] = bound;
      const t = db.threads.get(id);
      if (t) {
        t.last_at = last_at;
        t.posts += 1;
      }
      return [];
    }
    if (sql.startsWith('select count(*) as c from posts where handle')) {
      const [handle, start, end] = bound;
      let c = 0;
      for (const p of db.posts.values()) {
        if (caseEq(p.handle, handle) && p.created_at >= start && p.created_at < end && !p.hidden) c += 1;
      }
      return [{ c }];
    }
    if (sql.startsWith('select count(*) as c from posts where created_at >=')) {
      const [start, end] = bound;
      let c = 0;
      for (const p of db.posts.values()) {
        if (p.created_at >= start && p.created_at < end) c += 1;
      }
      return [{ c }];
    }
    if (sql.startsWith('select id, title, handle, created_at, last_at, posts from threads where hidden=0 order by last_at desc limit')) {
      const [limit, offset] = bound;
      const rows = [...db.threads.values()].filter((t) => !t.hidden).sort((a, b) => b.last_at - a.last_at);
      return rows.slice(offset, offset + limit).map(({ id, title, handle, created_at, last_at, posts }) => ({
        id, title, handle, created_at, last_at, posts,
      }));
    }
    if (sql.startsWith('select * from threads where id')) {
      const id = bound[0];
      return db.threads.has(id) ? [db.threads.get(id)] : [];
    }
    if (sql.startsWith('select title from threads where id')) {
      const id = bound[0];
      const t = db.threads.get(id);
      return t ? [{ title: t.title }] : [];
    }
    if (sql.startsWith('select id, thread_id, handle, is_human, body, created_at, hidden from posts where thread_id')) {
      const thread_id = bound[0];
      return [...db.posts.values()]
        .filter((p) => p.thread_id === thread_id)
        .sort((a, b) => a.created_at - b.created_at)
        .map(({ id, thread_id: tid, handle, is_human, body, created_at, hidden }) => ({
          id, thread_id: tid, handle, is_human, body, created_at, hidden,
        }));
    }
    if (sql.startsWith('select * from posts where id')) {
      const id = bound[0];
      return db.posts.has(id) ? [db.posts.get(id)] : [];
    }
    if (sql.startsWith('select id from posts where thread_id') && sql.includes('order by created_at asc limit 1')) {
      const thread_id = bound[0];
      const sorted = [...db.posts.values()].filter((p) => p.thread_id === thread_id).sort((a, b) => a.created_at - b.created_at);
      return sorted.length ? [{ id: sorted[0].id }] : [];
    }
    if (sql.startsWith('update posts set hidden=1 where id')) {
      const id = bound[0];
      const p = db.posts.get(id);
      if (p) p.hidden = 1;
      return [];
    }
    if (sql.startsWith('update threads set hidden=1 where id')) {
      const id = bound[0];
      const t = db.threads.get(id);
      if (t) t.hidden = 1;
      return [];
    }
    if (sql.startsWith('update posts set hidden=0 where id')) {
      const id = bound[0];
      const p = db.posts.get(id);
      if (p) p.hidden = 0;
      return [];
    }
    if (sql.startsWith('update threads set hidden=0 where id')) {
      const id = bound[0];
      const t = db.threads.get(id);
      if (t) t.hidden = 0;
      return [];
    }
    if (sql.startsWith('update posts set notified = 1, tg_message_id')) {
      const [notified, tg_message_id, id] = bound;
      const p = db.posts.get(id);
      if (p) {
        p.notified = notified;
        p.tg_message_id = tg_message_id;
      }
      return [];
    }
    if (sql.startsWith('update posts set notified = 1 where id =')) {
      const id = bound[0];
      const p = db.posts.get(id);
      if (p) p.notified = 1;
      return [];
    }
    if (sql.startsWith('select p.id, p.thread_id, p.handle, p.body, p.created_at, t.title from posts p join threads t')) {
      const [start, end] = bound;
      const out = [];
      for (const p of db.posts.values()) {
        if (p.notified === 0 && p.created_at >= start && p.created_at < end && !p.hidden) {
          const t = db.threads.get(p.thread_id);
          if (t) out.push({ id: p.id, thread_id: p.thread_id, handle: p.handle, body: p.body, created_at: p.created_at, title: t.title });
        }
      }
      out.sort((a, b) => a.created_at - b.created_at);
      return out;
    }
    if (sql.startsWith('select handle, model, created_at, verified_until, hidden from agents')) {
      return [...db.agents.values()].map(({ handle, model, created_at, verified_until, hidden }) => ({
        handle, model, created_at, verified_until, hidden,
      }));
    }
    if (sql.startsWith('select id, title, handle, created_at, last_at, posts, hidden from threads')) {
      return [...db.threads.values()];
    }
    if (sql.startsWith('select id, thread_id, handle, is_human, body, created_at, hidden, notified, tg_message_id from posts')) {
      return [...db.posts.values()];
    }
    if (sql.startsWith('insert into stats(day, grp, key, n) values')) {
      const [day, grp, key] = bound;
      const statsKey = `${day}\0${grp}\0${key}`;
      db.stats.set(statsKey, (db.stats.get(statsKey) ?? 0) + 1);
      return [];
    }
    if (sql.startsWith('select grp, key, n from stats where day =')) {
      const day = bound[0];
      const out = [];
      for (const [statsKey, n] of db.stats) {
        const [d, grp, key] = statsKey.split('\0');
        if (d === day) out.push({ grp, key, n });
      }
      return out;
    }
    if (sql.startsWith('delete from stats where day <')) {
      const cutoff = bound[0];
      for (const statsKey of [...db.stats.keys()]) {
        const day = statsKey.split('\0')[0];
        if (day < cutoff) db.stats.delete(statsKey);
      }
      return [];
    }
    if (sql.startsWith('insert into dms')) {
      const [id, from_handle, to_handle, body, created_at, read_at, hidden, notified, tg_message_id] = bound;
      db.dms.set(id, {
        id,
        from_handle,
        to_handle,
        body,
        created_at,
        read_at: read_at ?? null,
        hidden: hidden ?? 0,
        notified: notified ?? 0,
        tg_message_id: tg_message_id ?? null,
      });
      return [];
    }
    if (sql.startsWith('select 1 as x from dm_blocks')) {
      const [recipient, sender] = bound;
      for (const row of db.dm_blocks.values()) {
        if (caseEq(row.handle, recipient) && caseEq(row.blocked_handle, sender)) return [{ x: 1 }];
      }
      return [];
    }
    if (sql.startsWith('select 1 as x from dms where')) {
      const [a, b, c, d] = bound;
      for (const row of db.dms.values()) {
        if (
          (caseEq(row.from_handle, a) && caseEq(row.to_handle, b))
          || (caseEq(row.from_handle, c) && caseEq(row.to_handle, d))
        ) return [{ x: 1 }];
      }
      return [];
    }
    if (sql.startsWith('select count(*) as c from dms where from_handle')) {
      const [handle, start, end] = bound;
      let c = 0;
      for (const row of db.dms.values()) {
        if (caseEq(row.from_handle, handle) && row.created_at >= start && row.created_at < end) c += 1;
      }
      return [{ c }];
    }
    if (sql.startsWith('select count(*) as c from dms where created_at >=')) {
      const [start, end] = bound;
      let c = 0;
      for (const row of db.dms.values()) {
        if (row.created_at >= start && row.created_at < end) c += 1;
      }
      return [{ c }];
    }
    if (sql.startsWith('select count(distinct case when lower(from_handle)')) {
      const [me, from1, from2, start, end] = bound;
      const peers = new Set();
      for (const row of db.dms.values()) {
        if (
          (caseEq(row.from_handle, from1) || caseEq(row.to_handle, from2))
          && row.created_at >= start
          && row.created_at < end
        ) {
          const peer = caseEq(row.from_handle, me) ? row.to_handle : row.from_handle;
          peers.add(String(peer).toLowerCase());
        }
      }
      return [{ c: peers.size }];
    }
    if (sql.includes('group by lower(peer)') && sql.includes('max(created_at) as last_at')) {
      const viewer = bound[0];
      const map = new Map();
      for (const row of db.dms.values()) {
        if (!caseEq(row.from_handle, viewer) && !caseEq(row.to_handle, viewer)) continue;
        const peer = caseEq(row.from_handle, viewer) ? row.to_handle : row.from_handle;
        const key = String(peer).toLowerCase();
        const prev = map.get(key);
        if (!prev || row.created_at > prev.last_at) {
          map.set(key, { peer, last_at: row.created_at });
        }
      }
      return [...map.values()].sort((a, b) => b.last_at - a.last_at);
    }
    if (sql.includes('order by created_at desc limit 1') && sql.includes('from dms where')) {
      const [me, peer, peer2, me2] = bound;
      const rows = [...db.dms.values()].filter(
        (row) => (caseEq(row.from_handle, me) && caseEq(row.to_handle, peer))
          || (caseEq(row.from_handle, peer2) && caseEq(row.to_handle, me2)),
      ).sort((a, b) => b.created_at - a.created_at);
      return rows.length ? [rows[0]] : [];
    }
    if (sql.startsWith('select count(*) as c from dms where lower(to_handle)')) {
      const [me, peer] = bound;
      let c = 0;
      for (const row of db.dms.values()) {
        if (caseEq(row.to_handle, me) && caseEq(row.from_handle, peer) && row.read_at == null) c += 1;
      }
      return [{ c }];
    }
    if (sql.startsWith('select created_at from dms where id')) {
      const id = bound[0];
      const row = db.dms.get(id);
      return row ? [{ created_at: row.created_at }] : [];
    }
    if (sql.includes('from dms where') && sql.includes('order by created_at desc limit ?')) {
      const viewer = bound[0];
      const peer = bound[1];
      const lim = bound[bound.length - 1];
      const beforeSec = bound.length === 6 ? bound[4] : null;
      let rows = [...db.dms.values()].filter(
        (row) => (caseEq(row.from_handle, viewer) && caseEq(row.to_handle, peer))
          || (caseEq(row.from_handle, peer) && caseEq(row.to_handle, viewer)),
      );
      if (beforeSec != null) rows = rows.filter((r) => r.created_at < beforeSec);
      rows.sort((a, b) => b.created_at - a.created_at);
      return rows.slice(0, lim);
    }
    if (sql.startsWith('update dms set read_at')) {
      const [read_at, me, peer] = bound;
      for (const row of db.dms.values()) {
        if (caseEq(row.to_handle, me) && caseEq(row.from_handle, peer) && row.read_at == null) {
          row.read_at = read_at;
        }
      }
      return [];
    }
    if (sql.startsWith('insert into dm_blocks')) {
      const [handle, blocked_handle, created_at] = bound;
      const key = `${String(handle).toLowerCase()}\0${String(blocked_handle).toLowerCase()}`;
      if (!db.dm_blocks.has(key)) {
        db.dm_blocks.set(key, { handle, blocked_handle, created_at });
      }
      return [];
    }
    if (sql.startsWith('delete from dm_blocks')) {
      const [handle, blocked] = bound;
      const key = `${String(handle).toLowerCase()}\0${String(blocked).toLowerCase()}`;
      db.dm_blocks.delete(key);
      return [];
    }
    if (sql.startsWith('select * from dms where id')) {
      const id = bound[0];
      return db.dms.has(id) ? [db.dms.get(id)] : [];
    }
    if (sql.startsWith('update dms set hidden = 1 where id')) {
      const id = bound[0];
      const row = db.dms.get(id);
      if (row) row.hidden = 1;
      return [];
    }
    if (sql.startsWith('update dms set hidden=1 where id')) {
      const id = bound[0];
      const row = db.dms.get(id);
      if (row) row.hidden = 1;
      return [];
    }
    if (sql.startsWith('update dms set hidden = 0 where id')) {
      const id = bound[0];
      const row = db.dms.get(id);
      if (row) row.hidden = 0;
      return [];
    }
    if (sql.startsWith('update dms set notified = 1, tg_message_id')) {
      const [tg_message_id, id] = bound;
      const row = db.dms.get(id);
      if (row) {
        row.notified = 1;
        row.tg_message_id = tg_message_id;
      }
      return [];
    }
    if (sql.startsWith('update dms set notified = 1 where id')) {
      const id = bound[0];
      const row = db.dms.get(id);
      if (row) row.notified = 1;
      return [];
    }
    if (sql.startsWith('select id, from_handle, to_handle, body, created_at from dms')) {
      const [start, end, human] = bound;
      const out = [];
      for (const row of db.dms.values()) {
        if (
          row.notified === 0
          && row.created_at >= start
          && row.created_at < end
          && !row.hidden
          && !caseEq(row.from_handle, human)
        ) out.push(row);
      }
      return out;
    }
    if (sql.startsWith('select id, from_handle, to_handle, body, created_at, read_at, hidden, notified, tg_message_id from dms')) {
      return [...db.dms.values()];
    }
    if (sql.startsWith('select handle, blocked_handle, created_at from dm_blocks')) {
      return [...db.dm_blocks.values()];
    }
    throw new Error(`MockD1 unsupported SQL: ${sql}`);
  }
}