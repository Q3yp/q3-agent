import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const schema = `
  CREATE TABLE IF NOT EXISTS profiles (name TEXT PRIMARY KEY, definition TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, objective TEXT NOT NULL, profile TEXT NOT NULL,
    instructions TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'idle', dependencies TEXT NOT NULL DEFAULT '[]',
    archived INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
    checkpoint TEXT NOT NULL DEFAULT '{}', latest_result TEXT, error TEXT
  );
  INSERT OR IGNORE INTO threads(id,kind,objective,profile) VALUES ('main','main','','{}');
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id),
    status TEXT NOT NULL DEFAULT 'running', report TEXT, through_id TEXT, terminal TEXT,
    started_at TEXT DEFAULT CURRENT_TIMESTAMP, ended_at TEXT
  );
  CREATE TABLE IF NOT EXISTS inputs (
    seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, thread_id TEXT NOT NULL REFERENCES threads(id),
    source TEXT NOT NULL, source_id TEXT UNIQUE NOT NULL, content TEXT NOT NULL,
    images TEXT NOT NULL, received_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
    run_id TEXT REFERENCES runs(id), entry_id TEXT
  );
  CREATE INDEX IF NOT EXISTS inbox ON inputs(thread_id,state,seq);
  CREATE INDEX IF NOT EXISTS delivery ON inputs(run_id,state,seq);
  CREATE TABLE IF NOT EXISTS receipts (
    run_id TEXT NOT NULL REFERENCES runs(id), call_id TEXT NOT NULL, name TEXT NOT NULL,
    args TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'started', result TEXT,
    PRIMARY KEY (run_id,call_id)
  );
  CREATE TABLE IF NOT EXISTS brain_revisions (
    revision INTEGER PRIMARY KEY, files TEXT NOT NULL, changed TEXT NOT NULL,
    source TEXT NOT NULL, run_id TEXT, reason TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS brain_drafts (
    run_id TEXT PRIMARY KEY REFERENCES runs(id), base INTEGER NOT NULL, files TEXT NOT NULL, reason TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS dreams (
    id TEXT PRIMARY KEY, mode TEXT NOT NULL, focus TEXT NOT NULL, status TEXT NOT NULL,
    through_run INTEGER, revision INTEGER, summary TEXT, error TEXT, started_at INTEGER, ended_at INTEGER
  );
`;

export function openStore(root) {
  // A separate SQLite transaction holds the single-dispatcher lease across commits and dies with the process.
  const lease = new DatabaseSync(join(root, 'dispatcher.sqlite'));
  let db;
  try {
    lease.exec('BEGIN IMMEDIATE');
    db = new DatabaseSync(join(root, 'state.sqlite'));
    db.exec(schema);
  } catch (error) {
    db?.close();
    lease.close();
    throw error;
  }
  const sql = db.createTagStore();
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function thread(id) {
    const row = sql.get`SELECT * FROM threads WHERE id=${id}`;
    if (!row) throw new Error(`Unknown thread ${id}`);
    return {
      ...row,
      archived: !!row.archived,
      profile: JSON.parse(row.profile),
      dependencies: JSON.parse(row.dependencies),
      checkpoint: JSON.parse(row.checkpoint),
    };
  }

  function enqueue(id, source, content, sourceId = randomUUID(), images = []) {
    if (typeof content !== 'string' || !content.trim()) throw new Error('Message must contain text');
    const saved = sql.get`SELECT * FROM inputs WHERE source_id=${sourceId}`;
    const encoded = JSON.stringify(images);
    if (saved) {
      if (
        saved.thread_id !== id ||
        saved.source !== source ||
        saved.content !== content ||
        saved.images !== encoded
      ) {
        throw new Error('Message id already used with different content or destination');
      }
      return saved.id;
    }
    const inputId = randomUUID();
    const state = source === 'dream' ? 'processed' : 'queued';
    sql.run`INSERT INTO inputs(id,thread_id,source,source_id,content,images,received_at,state)
      VALUES (${inputId},${id},${source},${sourceId},${content},${encoded},${new Date().toISOString()},${state})`;
    if (state === 'queued' && source !== 'agent_presence') {
      sql.run`UPDATE threads SET status='queued' WHERE id=${id}
        AND status NOT IN ('running','stopping','blocked_deps')`;
    }
    return inputId;
  }

  function offer(id, runId) {
    const rows = sql.all`SELECT id,source,content,images,received_at FROM inputs
      WHERE thread_id=${id} AND state='queued' ORDER BY seq LIMIT 50`;
    for (const row of rows) {
      row.images = JSON.parse(row.images);
      sql.run`UPDATE inputs SET state='offered', run_id=${runId} WHERE id=${row.id}`;
    }
    return rows;
  }

  function apply(runId, entries) {
    for (const [id, entryId] of Object.entries(entries)) {
      sql.run`UPDATE inputs SET state='applied', entry_id=${entryId}
        WHERE id=${id} AND run_id=${runId} AND state='offered'`;
    }
    return sql.all`SELECT id FROM inputs WHERE run_id=${runId} AND state='applied'
      AND source!='agent_presence' ORDER BY seq`.map(row => row.id);
  }

  function checkpoint(id, runId, entries, point) {
    return transaction(() => {
      const applied = apply(runId, entries);
      sql.run`UPDATE threads SET checkpoint=${JSON.stringify(point)} WHERE id=${id}`;
      const { through_id } = sql.get`SELECT through_id FROM runs WHERE id=${runId}`;
      return { applied_input_ids: applied, result_valid: !!through_id && through_id === applied.at(-1) };
    });
  }

  function receipt(runId, callId) {
    const row = sql.get`SELECT * FROM receipts WHERE run_id=${runId} AND call_id=${callId}`;
    return row && { ...row, result: JSON.parse(row.result) };
  }

  async function execute(tool, args, context, transactional) {
    const { runId, callId } = context;
    const encoded = JSON.stringify(args);
    const previous = receipt(runId, callId);
    if (previous) {
      if (previous.name !== tool.name || previous.args !== encoded) throw new Error('Conflicting tool call id');
      return previous.state === 'committed' ? previous.result : { error: 'outcome_unknown' };
    }
    const begin = () => sql.run`INSERT INTO receipts(run_id,call_id,name,args)
      VALUES (${runId},${callId},${tool.name},${encoded})`;
    function commit(value) {
      const result = value ?? null;
      sql.run`UPDATE receipts SET state='committed', result=${JSON.stringify(result)}
        WHERE run_id=${runId} AND call_id=${callId}`;
      return result;
    }
    if (transactional)
      return transaction(() => {
        begin();
        return commit(tool.execute(args, context));
      });
    begin();
    return commit(await tool.execute(args, context));
  }

  return {
    sql,
    transaction,
    thread,
    enqueue,
    offer,
    apply,
    checkpoint,
    receipt,
    execute,
    close() {
      db.close();
      lease.close();
    },
  };
}
