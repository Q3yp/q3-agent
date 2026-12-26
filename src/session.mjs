import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { createCompaction, compactionSettings } from './compaction.mjs';
import { discovery } from './discovery.mjs';
import { traceRecorder } from './trace.mjs';
import {
  danglingCalls,
  durableCheckpoint,
  entryInputIds,
  inputEnvelope,
  repairDangling,
  toolResult,
  verifySession,
} from './transcript.mjs';

export async function openRun(spec, controller, emit) {
  const { root, cwd, modelRuntime, model, inputs, thread } = spec;
  const dir = join(root, 'sessions', thread.id);
  const agentDir = join(root, 'host-config');
  for (const p of [dir, agentDir]) await mkdir(p, { recursive: true });
  const path = join(dir, 'session.jsonl');
  await verifySession(path, thread.checkpoint);
  const manager = SessionManager.open(path, dir, cwd);
  const unresolved = danglingCalls(manager);
  if (unresolved.length) repairDangling(manager, controller.receipts(unresolved));
  const runMarker = manager.appendCustomEntry('q3-run', { run_id: spec.id });
  const admitted = new Set(inputs.map(n => n.id));
  let session, failure, checkpointResult;
  let scannedLeaf = runMarker,
    acknowledged = {},
    materialized = {};
  const lastTimeEntry = manager
    .getBranch()
    .findLast(entry => entry.type === 'custom_message' && entry.customType === 'q3-time');
  let lastTime = lastTimeEntry ? Date.parse(lastTimeEntry.timestamp) : -Infinity;
  const timeZone = spec.timeZone || 'UTC';
  const reminderWatermarks = new Set();
  const maxConsecutiveLengthTruncations = spec.maxConsecutiveLengthTruncations ?? 2;
  let consecutiveLengthTruncations = 0;
  let lengthLimitStopped = false;
  const metrics = {
    initial_tool_count: 0,
    total_tool_count: 0,
    deferred_tool_count: spec.tools.filter(t => t.deferred).length,
    loaded_deferred_tools: [],
    load_tools_calls: 0,
    turns: 0,
    tool_calls: 0,
    tool_errors: 0,
    max_parallel_tools: 0,
    compaction_count: 0,
    length_truncations: 0,
  };
  let inFlightTools = 0;
  const settings = SettingsManager.inMemory({
    steeringMode: 'all',
    retry: { enabled: false },
    cacheWarming: 'off',
    compaction: compactionSettings(model, spec.compactionTokenLimit, spec.keepRecentTokens),
  });
  function scanInputs() {
    let entry = manager.getLeafEntry();
    const added = {};
    while (entry && entry.id !== scannedLeaf && entry.id !== runMarker) {
      for (const id of entryInputIds(entry)) if (admitted.has(id)) added[id] = entry.id;
      entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
    }
    if (entry?.id !== scannedLeaf) materialized = {};
    Object.assign(materialized, added);
    scannedLeaf = manager.getLeafId();
  }
  let checkpointChain = Promise.resolve();
  let lastCheckpointedLeaf = null;
  function hasUnacknowledgedInputs() {
    return Object.entries(materialized).some(([id, entry]) => acknowledged[id] !== entry);
  }
  function checkpoint(settling = false) {
    const task = checkpointChain.then(async () => {
      scanInputs();
      const leafId = manager.getLeafId();
      if (!settling && checkpointResult && lastCheckpointedLeaf === leafId && !hasUnacknowledgedInputs()) {
        return checkpointResult;
      }
      const markerEntries = { ...materialized };
      const point = await durableCheckpoint(manager);
      checkpointResult = controller.checkpoint(markerEntries, point);
      acknowledged = markerEntries;
      lastCheckpointedLeaf = point.leaf_id;
      return checkpointResult;
    });
    checkpointChain = task.catch(error => {
      failure = error;
    });
    return task;
  }
  let providerStarted = false;
  async function beforeProvider() {
    if (failure) throw failure;
    scanInputs();
    if (!providerStarted || hasUnacknowledgedInputs()) {
      await checkpoint();
      providerStarted = true;
    }
  }
  function appendTime() {
    const now = Date.now();
    if (now - lastTime <= 60_000) return [];
    const formatted = new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'longOffset',
    }).format(now);
    const content = `[Current time, ${timeZone}]\n${formatted}`;
    const customType = 'q3-time';
    const entry = manager.getEntry(manager.appendCustomMessageEntry(customType, content, false));
    lastTime = Date.parse(entry.timestamp);
    return [{ role: 'custom', customType, content, display: false, timestamp: lastTime }];
  }
  const compaction = createCompaction(
    manager,
    checkpoint,
    spec.instructions,
    beforeProvider,
    controller.context,
    appendTime,
    () => {
      metrics.compaction_count += 1;
    },
  );
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    agentsFilesOverride: () => ({ agentsFiles: [] }),
    systemPromptOverride: () => spec.instructions,
    extensionFactories: [
      pi => {
        compaction.extension(pi);
        pi.on('before_agent_start', () => ({ systemPrompt: spec.instructions }));
        pi.on('context', async (event, ctx) => {
          try {
            if (consecutiveLengthTruncations >= maxConsecutiveLengthTruncations) {
              lengthLimitStopped = true;
              session.clearQueue();
              ctx.abort();
              return;
            }
            await beforeProvider();
            const brain = spec.brain?.message();
            const timeEntries = appendTime();
            if (brain || timeEntries.length) {
              return { messages: [...(brain ? [brain] : []), ...event.messages, ...timeEntries] };
            }
          } catch (e) {
            failure = e;
            session.clearQueue();
            ctx.abort();
          }
        });
        pi.on('agent_before_settle', async (event, ctx) => {
          if (thread.kind !== 'worker' || event.outcome !== 'completed' || failure || lengthLimitStopped) return;
          try {
            const result = await checkpoint(true);
            if (!result.result_valid && consecutiveLengthTruncations >= maxConsecutiveLengthTruncations) {
              lengthLimitStopped = true;
              return;
            }
            const watermark = result.applied_input_ids.at(-1);
            if (!result.result_valid && !reminderWatermarks.has(watermark)) {
              reminderWatermarks.add(watermark);
              const reminderText =
                consecutiveLengthTruncations > 0
                  ? 'Your previous response hit the output token limit before producing a report. Keep reasoning very brief and immediately call report_result with your concise findings covering the latest applied update.'
                  : 'Record the current task outcome with report_result, covering the latest applied update.';
              return {
                entries: [
                  { type: 'custom_message', customType: 'report-reminder', content: reminderText, display: false },
                ],
                continue: true,
              };
            }
          } catch (e) {
            failure = e;
            session.clearQueue();
            ctx.abort();
          }
        });
      },
    ],
  });
  await loader.reload();
  async function executeTool(tool, callId, args, signal) {
    await checkpoint();
    signal?.throwIfAborted();
    return toolResult(await controller.execute(tool, callId, args, signal));
  }

  const customTools = spec.tools.map(tool => {
    if (!spec.nativeTools.includes(tool)) {
      return {
        name: tool.name,
        label: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        executionMode: tool.parallel ? 'parallel' : 'sequential',
        execute: (callId, args, signal) => executeTool(tool, callId, args, signal),
      };
    }
    return {
      ...tool,
      execute(callId, args, signal, onUpdate, ctx) {
        const action = {
          name: tool.name,
          execute: async () => ({
            type: 'q3:pi-result',
            value: await tool.execute(callId, args, signal, onUpdate, ctx),
          }),
        };
        return executeTool(action, callId, args, signal);
      },
    };
  });
  const catalog = discovery(spec.tools, manager, () => session, metrics);
  if (catalog) customTools.push(catalog.tool);
  customTools.push(compaction.tool);
  metrics.total_tool_count = customTools.length;
  ({ session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model,
    thinkingLevel: 'off',
    settingsManager: settings,
    resourceLoader: loader,
    sessionManager: manager,
    tools: customTools.map(t => t.name),
    customTools,
  }));
  await session.bindExtensions({
    mode: 'rpc',
    onError: error => {
      failure = new Error(error.error);
      session.clearQueue();
      session.abort();
    },
  });
  compaction.bind(session);
  if (catalog) session.setActiveToolsByName([...catalog.initial, catalog.tool.name, compaction.tool.name]);
  metrics.initial_tool_count = session.getActiveToolNames().length;
  async function enqueue(input) {
    if (input.source === 'agent_presence') {
      await session.sendCustomMessage(
        {
          customType: 'agent-presence',
          content: input.content,
          display: true,
          details: { input_id: input.id, source: 'system' },
        },
        { deliverAs: 'steer' },
      );
    } else await session.steer(inputEnvelope(input), input.images);
  }
  let lastNonemptyReply = '';
  let lastStream = 0;
  const recordTrace = traceRecorder(manager, spec.id);
  const unsubscribe = session.subscribe(event => {
    recordTrace(event);
    if (event.type === 'turn_start') metrics.turns += 1;
    if (event.type === 'tool_execution_start') {
      metrics.tool_calls += 1;
      inFlightTools += 1;
      metrics.max_parallel_tools = Math.max(metrics.max_parallel_tools, inFlightTools);
    }
    if (event.type === 'tool_execution_end') {
      if (event.isError) metrics.tool_errors += 1;
      inFlightTools = Math.max(0, inFlightTools - 1);
    }
    if (event.type === 'message_update' && event.message.role === 'assistant' && Date.now() - lastStream >= 120) {
      lastStream = Date.now();
      emit({
        kind: 'stream',
        content: event.message.content
          .filter(c => c.type === 'text')
          .map(c => c.text)
          .join(''),
        message_id: String(event.message.timestamp),
      });
    }
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      if (event.message.stopReason === 'length') {
        consecutiveLengthTruncations += 1;
        metrics.length_truncations += 1;
      } else {
        consecutiveLengthTruncations = 0;
      }
      const content = event.message.content
        .filter(c => c.type === 'text')
        .map(c => c.text)
        .join('');
      if (thread.kind === 'main' && event.message.stopReason === 'stop' && content.trim())
        lastNonemptyReply = content.trim();
      emit({ kind: 'stream', content, message_id: String(event.message.timestamp) });
    }
    if (event.type === 'compaction_start') emit({ kind: 'stream', content: '', status: 'compacting' });

    if (['tool_execution_start', 'tool_execution_end'].includes(event.type))
      emit({ kind: 'tool', name: event.toolName, status: event.type.endsWith('start') ? 'running' : 'settled' });
  });
  let stopping = false,
    stopReason = 'cancelled';
  return {
    async steer(inputs) {
      if (stopping) throw new Error('Run is stopping');
      if (!session.isStreaming) return false;
      for (const item of inputs) {
        admitted.add(item.id);
        await enqueue(item);
      }
      return true;
    },
    stop(reason = 'cancelled') {
      stopping = true;
      stopReason = reason;
      session.clearQueue(); // Must precede abort: abort can flush queued steering into history.
      void session.abort().catch(error => {
        failure = error;
      });
    },
    async run() {
      try {
        if (stopping) return { outcome: stopReason };
        if (session.pendingMessageCount !== 0) throw new Error('Unexpected pending native input queue');
        const [first, ...queued] = inputs;
        for (const item of queued) await enqueue(item);
        if (stopping) return { outcome: stopReason };
        await session.prompt(inputEnvelope(first), { expandPromptTemplates: false, images: first.images || [] });
        session.clearQueue();
        await checkpoint();
        const last = session.state.messages.findLast(m => m.role === 'assistant');
        const lengthStopNote = lengthLimitStopped
          ? `Output hit max_tokens (${model.maxTokens}) ${consecutiveLengthTruncations} consecutive times; stopped to avoid truncation spin.`
          : '';
        const outcome = stopping
          ? stopReason
          : failure
            ? 'failed'
            : lengthLimitStopped
              ? 'completed'
              : last?.stopReason === 'error' || last?.stopReason === 'aborted'
                ? 'failed'
                : 'completed';
        const terminal = {
          kind: 'settled',
          run_id: spec.id,
          model: model.id,
          provider: model.provider,
          stop_reason: last?.stopReason,
          outcome,
          last_nonempty_reply: lastNonemptyReply,
          content: lengthStopNote || session.getLastAssistantText(),
          error: failure?.message || (lengthLimitStopped ? '' : last?.errorMessage || ''),
          applied_input_ids: checkpointResult?.applied_input_ids || [],
          result_valid: checkpointResult?.result_valid || false,
          metrics,
        };
        manager.appendCustomEntry('q3-settled', terminal);
        await checkpoint();
        return terminal;
      } finally {
        emit({ kind: 'stream', content: '', status: 'settled' });
        unsubscribe();
        session.dispose();
      }
    },
  };
}
