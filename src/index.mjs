import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createCodingTools } from '@earendil-works/pi-coding-agent';
import { createModels } from './models.mjs';
import { openStore } from './store.mjs';
import { createDispatch } from './dispatch.mjs';
import { coordinationTools, instructions } from './coordination.mjs';
import { openRun } from './session.mjs';
import { inspectSession } from './transcript.mjs';
import { historyItem, historyPage } from './history.mjs';
import { runTrace } from './trace.mjs';
import { brainTool, createBrain } from './brain.mjs';
import { openConstitution } from './constitution.mjs';
import { createDream } from './dream.mjs';

export async function openAgent(options) {
  const root = resolve(options.directory ?? '.q3-agent');
  const { concurrency = 5, failureLimit = 3, onEvent } = options;
  const cwd = resolve(options.cwd ?? process.cwd());
  const nativeTools = options.nativeTools === false ? [] : createCodingTools(cwd);
  const withDefaults = (tools = []) => [
    ...nativeTools.filter(native => !tools.some(tool => tool.name === native.name)),
    ...tools,
  ];
  const mainTools = withDefaults(options.mainTools);
  const workerTools = withDefaults(options.workerTools);
  const profiles = { general: {}, ...options.profiles };
  for (const value of [concurrency, failureLimit, options.maxConsecutiveLengthTruncations ?? 2]) {
    if (!Number.isInteger(value) || value < 1) throw new RangeError('Limits must be positive integers');
  }
  await mkdir(root, { recursive: true });
  const models = await createModels(root, options);
  for (const profile of Object.values(profiles)) {
    models.select(profile.model);
    for (const name of profile.tools ?? []) {
      if (!workerTools.some(tool => tool.name === name)) throw new Error(`Unknown worker tool ${name}`);
    }
  }
  const store = openStore(root);
  const { sql, transaction, thread } = store;
  const brain = options.evolution === false ? null : createBrain(store);
  let readConstitution, dream;
  const dispatch = createDispatch(store, { profiles, failureLimit, brain });
  const active = new Map();
  let closing = false;
  let fatal;
  const sessionPath = id => join(root, 'sessions', thread(id).id, 'session.jsonl');

  function list() {
    return sql.all`SELECT id,kind,status,objective,archived,latest_result,error,dependencies,
      json_extract(profile,'$.name') AS name FROM threads ORDER BY rowid`.map(row => ({
      ...row,
      archived: !!row.archived,
      dependencies: JSON.parse(row.dependencies),
    }));
  }

  function history(id = 'main', { before, limit, tools = false } = {}) {
    return historyPage(sessionPath(id), { before, limit, worker: tools });
  }

  function validateTools(builtins, supplied) {
    const names = new Set(['compact', 'search_tools', ...builtins.map(tool => tool.name)]);
    for (const tool of supplied) {
      if (
        typeof tool.name !== 'string' ||
        !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(tool.name) ||
        names.has(tool.name) ||
        typeof tool.execute !== 'function' ||
        !tool.description ||
        !tool.parameters
      ) {
        throw new Error(`Invalid or duplicate tool ${tool.name}`);
      }
      names.add(tool.name);
    }
  }

  const coordination = { store, dispatch, list, history, profiles, workerTools };

  function controller(run, builtins) {
    const {
      id: runId,
      thread: { id: threadId, kind },
    } = run;
    return {
      context: () =>
        kind === 'worker'
          ? { threadId, objective: run.thread.objective }
          : {
              workers: list()
                .filter(t => t.kind === 'worker' && !t.archived)
                .map(({ id, status, objective }) => ({ id, status, objective })),
            },
      checkpoint(entries, point) {
        const result = store.checkpoint(threadId, runId, entries, point);
        schedule();
        return result;
      },
      receipts: calls => calls.map(({ runId, call }) => store.receipt(runId, call.id)).filter(Boolean),
      async execute(tool, callId, args, signal) {
        const context = { runId, threadId, callId, signal };
        const transactional = builtins.includes(tool) && tool.transactional;
        const result = await store.execute(tool, args, context, transactional);
        if (transactional) schedule();
        return result;
      },
    };
  }

  async function reconcile(run, fallback) {
    const { entries, terminal } = await inspectSession(
      sessionPath(run.thread.id),
      run.id,
      thread(run.thread.id).checkpoint,
    );
    return transaction(() => {
      store.apply(run.id, entries);
      return dispatch.finish(run.id, terminal ?? fallback);
    });
  }

  async function execute(run) {
    const { id, thread: target } = run;
    const emit = event => onEvent?.({ thread_id: target.id, run_id: id, ...event });
    let terminal;
    try {
      const allow = target.profile.tools;
      const supplied =
        target.kind === 'main' ? mainTools : workerTools.filter(t => !allow || allow.includes(t.name));
      const builtins = coordinationTools({ ...coordination, ...run });
      const runBrain = target.kind === 'main' ? brain?.forRun(id) : undefined;
      if (runBrain) builtins.push(runBrain.tool);
      const tools = [...builtins, ...supplied];
      const constitution = runBrain ? await readConstitution() : undefined;
      const spec = {
        id,
        root,
        cwd,
        nativeTools,
        thread: target,
        brain: runBrain,
        inputs: run.inputs,
        tools,
        modelRuntime: models.modelRuntime,
        model: models.select(target.profile.model),
        instructions: instructions(options, target, tools, constitution),
        timeZone: options.timeZone,
        compactionTokenLimit: options.compactionTokenLimit,
        keepRecentTokens: options.keepRecentTokens,
        maxConsecutiveLengthTruncations: options.maxConsecutiveLengthTruncations,
      };
      run.handle = await openRun(spec, controller(run, builtins), emit);
      emit({ kind: 'started' });
      if (run.stopReason) run.handle.stop(run.stopReason);
      terminal = await run.handle.run();
      if (run.steering) await run.steering;
      if (run.steerError) terminal = { ...terminal, outcome: 'failed', error: run.steerError.message };
    } catch (error) {
      const result = await reconcile(run, { outcome: run.stopReason ?? 'failed', error: error.message });
      emit({ kind: 'settled', ...result });
      return;
    }
    const result = transaction(() => dispatch.finish(id, terminal));
    emit({ kind: 'settled', ...result });
  }

  function requestStop(run, reason) {
    if (run.stopReason) return;
    run.stopReason = reason;
    run.handle?.stop(reason);
  }

  function steer(run) {
    const { id, thread: target } = run;
    const { status } = sql.get`SELECT status FROM threads WHERE id=${target.id}`;
    if (status === 'stopping') return requestStop(run, 'cancelled');
    if (status !== 'running' || !run.handle || run.stopReason || run.steering) return;
    if (sql.get`SELECT 1 FROM inputs WHERE run_id=${id} AND state='offered' LIMIT 1`) return;
    const inputs = transaction(() => store.offer(target.id, id));
    if (!inputs.length) return;
    run.steering = run.handle
      .steer(inputs)
      .then(offered => {
        if (!offered) sql.run`UPDATE inputs SET state='queued',run_id=NULL WHERE run_id=${id} AND state='offered'`;
      })
      .catch(error => {
        run.steerError = error;
        requestStop(run, 'failed');
      })
      .finally(() => {
        run.steering = null;
      });
  }

  function pump() {
    if (closing || fatal) return;
    let workers = [...active.values()].filter(r => r.thread.kind === 'worker').length;
    const ready = sql.all`SELECT t.id,t.kind FROM threads t JOIN inputs i ON t.id=i.thread_id
      WHERE t.status='queued' AND NOT t.archived AND i.state='queued'
      GROUP BY t.id ORDER BY min(i.seq)`;
    for (const row of ready) {
      if (active.has(row.id) || (row.kind === 'worker' && workers >= concurrency)) continue;
      const run = transaction(() => dispatch.claim(row.id));
      active.set(row.id, run);
      if (row.kind === 'worker') workers++;
      run.done = execute(run)
        .catch(error => {
          fatal = error;
        })
        .finally(() => {
          active.delete(row.id);
          schedule();
        });
    }
    for (const run of active.values()) steer(run);
    if (!active.size)
      dream?.idle()?.catch(error => {
        fatal = error;
      });
  }

  let scheduled = false;
  function schedule() {
    if (scheduled || closing) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      try {
        pump();
      } catch (error) {
        fatal = error;
      }
    });
  }

  function change(fn) {
    if (closing) throw new Error('Agent is closing');
    if (fatal) throw fatal;
    const result = transaction(fn);
    schedule();
    return result;
  }

  async function waitForIdle() {
    do {
      await Promise.resolve();
      if (fatal) throw fatal;
      await Promise.all([...Array.from(active.values(), r => r.done), dream?.running]);
    } while (active.size || scheduled || dream?.running);
    if (fatal) throw fatal;
    if (closing) throw new Error('Agent is closing');
    return list();
  }

  try {
    if (brain) {
      readConstitution = await openConstitution(root);
      dream = createDream({
        store,
        brain,
        models,
        config: options.evolution ?? {},
        onEvent,
        schedule,
        readConstitution,
      });
    }
    for (const [kind, supplied] of [
      ['main', mainTools],
      ['worker', workerTools],
    ]) {
      const builtins = coordinationTools({ ...coordination, thread: { kind } });
      if (kind === 'main' && brain) builtins.push(brainTool);
      validateTools(builtins, supplied);
    }
    for (const row of sql.all`SELECT id,thread_id FROM runs WHERE status='running'`) {
      await reconcile({ id: row.id, thread: thread(row.thread_id) }, { outcome: 'interrupted' });
    }
  } catch (error) {
    store.close();
    throw error;
  }
  schedule();
  return {
    brain: brain && { ...brain.api, status: dream.status },
    async dream(focus = '') {
      if (!dream) throw new Error('Evolution is disabled');
      const id = change(() => dream.request(`/dream ${focus}`.trim(), focus));
      await waitForIdle();
      const pass = sql.get`SELECT * FROM dreams WHERE id=${id}`;
      if (pass.status !== 'completed') throw new Error(pass.error ?? `Dream ${pass.status}`);
      return pass;
    },
    send(content, { id, images } = {}) {
      const sourceId = id == null ? undefined : `user:${id}`;
      const command =
        dream &&
        !images?.length &&
        typeof content === 'string' &&
        /^\/dream(?:\s+([\s\S]*))?$/i.exec(content.trim());
      if (command) return change(() => dream.request(content, command[1]?.trim() ?? '', sourceId));
      return change(() => store.enqueue('main', 'user', content, sourceId, images));
    },
    delegate: args => change(() => dispatch.delegate(args)),
    stop: (id = 'main') => change(() => dream?.stop(id) ?? dispatch.stop(id)),
    archive: id => change(() => dispatch.archive(id, true)),
    restore: id => change(() => dispatch.archive(id, false)),
    list,
    history,
    waitForIdle,
    historyItem: (id, cursor) => historyItem(sessionPath(id), cursor, true),
    trace: (id, runId) => runTrace(sessionPath(id), runId),
    async close() {
      closing = true;
      for (const run of active.values()) requestStop(run, 'interrupted');
      await Promise.all([...Array.from(active.values(), r => r.done), dream?.close()]);
      store.close();
      if (fatal) throw fatal;
    },
  };
}
