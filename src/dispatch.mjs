import { randomUUID } from 'node:crypto';

export function createDispatch(store, { profiles, failureLimit, brain }) {
  const { sql, thread, enqueue, offer } = store;

  function roles() {
    const saved = sql.all`SELECT name,definition FROM profiles`;
    return { ...Object.fromEntries(saved.map(p => [p.name, JSON.parse(p.definition)])), ...profiles };
  }

  function worker(id) {
    const target = thread(id);
    if (target.kind !== 'worker') throw new Error('Expected a worker thread');
    return target;
  }

  function dependencies(id, ids) {
    const seen = new Set();
    const pending = [...ids];
    while (pending.length) {
      const other = pending.pop();
      if (other === id) throw new Error('Dependency cycle');
      if (seen.has(other)) continue;
      seen.add(other);
      const upstream = worker(other);
      if (
        ['failed', 'cancelled', 'blocked', 'stopping'].includes(upstream.status) ||
        (upstream.archived && upstream.status !== 'idle')
      ) {
        throw new Error(`Upstream ${other} is ${upstream.status}`);
      }
      pending.push(...upstream.dependencies);
    }
  }

  function delegate({ message, name, thread_id, depends_on }) {
    const id = thread_id ?? randomUUID();
    const target = thread_id ? worker(id) : null;
    if (target?.archived || ['stopping', 'blocked'].includes(target?.status)) {
      throw new Error('Worker is archived, stopping or blocked');
    }
    if (target && name && target.profile.name !== name) throw new Error('Worker profile mismatch');
    const deps = [...new Set(depends_on ?? target?.dependencies)];
    if (deps.length && target?.status === 'running') throw new Error('Cannot delay an already running thread');
    dependencies(id, deps);
    if (!target) {
      const role = name ?? 'general';
      const available = roles();
      if (!Object.hasOwn(available, role)) throw new Error(`Unknown profile ${role}`);
      const profile = JSON.stringify({ ...available[role], name: role });
      sql.run`INSERT INTO threads(id,kind,objective,profile) VALUES (${id},'worker',${message},${profile})`;
    }
    if (deps.length || target?.status === 'blocked_deps') {
      sql.run`UPDATE threads SET dependencies=${JSON.stringify(deps)},
        status=${deps.length ? 'blocked_deps' : 'queued'} WHERE id=${id}`;
    }
    const input_id = enqueue(id, 'delegate', message);
    promote();
    return { thread_id: id, input_id, status: thread(id).status };
  }

  function promote() {
    for (const { id } of sql.all`SELECT id FROM threads WHERE status='blocked_deps' ORDER BY rowid`) {
      const deps = thread(id).dependencies.map(worker);
      if (!deps.every(dep => dep.status === 'idle' && dep.latest_result)) continue;
      const evidence = deps.map(dep => ({ thread_id: dep.id, summary: dep.latest_result }));
      enqueue(id, 'dependencies', JSON.stringify(evidence));
      sql.run`UPDATE threads SET status='queued',dependencies='[]' WHERE id=${id}`;
    }
  }

  function stop(id) {
    const current = thread(id);
    if (current.status === 'running') {
      sql.run`UPDATE threads SET status='stopping' WHERE id=${id}`;
    } else if (['queued', 'blocked_deps'].includes(current.status)) {
      sql.run`UPDATE threads SET status='cancelled',dependencies='[]' WHERE id=${id}`;
      if (current.kind === 'worker') notifyFailure(id, 'cancelled');
    } else return { status: current.status };
    sql.run`UPDATE inputs SET state='cancelled' WHERE thread_id=${id} AND state='queued'`;
    return { status: thread(id).status };
  }

  function archive(id, archived) {
    const target = worker(id);
    if (['running', 'queued', 'stopping', 'blocked_deps'].includes(target.status)) {
      throw new Error('Stop active work before archiving');
    }
    sql.run`UPDATE threads SET archived=${Number(archived)} WHERE id=${id}`;
    return { thread_id: id, archived };
  }

  function claim(id) {
    const runId = randomUUID();
    const current = thread(id);
    sql.run`INSERT INTO runs(id,thread_id) VALUES (${runId},${id})`;
    const inputs = offer(id, runId);
    if (current.kind === 'main') {
      const user = inputs.findLast(item => item.source === 'user');
      if (user) current.objective = user.content.slice(0, 800);
    }
    for (const peer of sql.all`SELECT id,objective FROM threads WHERE status='running'`) {
      const notice = agent => `Active agent ${agent.id}. Objective: ${agent.objective.slice(0, 240)}`;
      if (current.objective) enqueue(peer.id, 'agent_presence', notice(current));
      if (peer.objective) enqueue(id, 'agent_presence', notice(peer));
    }
    sql.run`UPDATE threads SET status='running',objective=${current.objective},error=NULL WHERE id=${id}`;
    return { id: runId, thread: current, inputs };
  }

  function notifyFailure(id, status, error) {
    const blocked = sql.all`SELECT id FROM threads WHERE status='blocked_deps'
      AND EXISTS (SELECT 1 FROM json_each(dependencies) WHERE value=${id})`.map(row => row.id);
    enqueue('main', 'worker_result', JSON.stringify({ thread_id: id, outcome: status, error, blocked }));
  }

  function finish(runId, terminal) {
    const run = sql.get`SELECT * FROM runs WHERE id=${runId}`;
    if (run.status !== 'running') return;
    const current = thread(run.thread_id);
    const { id, kind } = current;
    const outcome = current.status === 'stopping' ? 'cancelled' : terminal.outcome;
    const error = outcome === 'failed' ? terminal.error || 'Run failed' : null;
    sql.run`UPDATE runs SET status=${outcome},terminal=${JSON.stringify(terminal)},ended_at=CURRENT_TIMESTAMP
      WHERE id=${runId}`;
    sql.run`UPDATE inputs SET state='processed' WHERE run_id=${runId} AND state='applied'`;
    sql.run`UPDATE inputs SET state=${outcome === 'cancelled' ? 'cancelled' : 'queued'},run_id=NULL
      WHERE run_id=${runId} AND state='offered'`;
    sql.run`UPDATE inputs SET state='cancelled' WHERE thread_id=${id} AND state='queued' AND source='agent_presence'`;

    let status = outcome;
    let result = current.latest_result;
    let failures = current.failures;
    if (outcome === 'completed') {
      status = 'idle';
      failures = 0;
      if (kind === 'worker') {
        const report =
          terminal.result_valid && run.report
            ? JSON.parse(run.report)
            : {
                outcome: 'needs_review',
                summary: terminal.content || 'No report for the latest input.',
              };
        if (report.outcome !== 'completed') status = 'needs_input';
        result = report.summary;
        enqueue('main', 'worker_result', JSON.stringify({ thread_id: id, ...report }), `result:${runId}`);
      } else result = terminal.content || terminal.last_nonempty_reply || '';
    } else if (outcome === 'interrupted') {
      const applied = sql.get`SELECT id FROM inputs WHERE run_id=${runId} AND state='processed' AND source!='agent_presence'`;
      if (applied) enqueue(id, 'recovery', 'Resume the interrupted task from saved messages and tool outcomes.');
    } else if (kind === 'worker') {
      if (outcome === 'failed' && ++failures >= failureLimit) status = 'blocked';
      notifyFailure(id, status, error);
    }
    if (
      !['failed', 'blocked'].includes(status) &&
      sql.get`SELECT id FROM inputs WHERE thread_id=${id} AND state='queued'`
    ) {
      status = 'queued';
    }
    sql.run`UPDATE threads SET status=${status},latest_result=${result},failures=${failures},error=${error}
      WHERE id=${id}`;
    if (kind === 'worker') promote();
    const edit =
      kind === 'main' && brain?.settle(runId, outcome === 'completed' && terminal.stop_reason === 'stop');
    return { ...terminal, outcome, status, latest_result: result, ...(edit && { brain: edit }) };
  }

  return { delegate, worker, stop, archive, claim, finish, roles };
}
