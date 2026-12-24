import { reverseEntries } from './jsonl.mjs';

const textOf = content => {
  const text = (content || [])
    .filter(c => c.type === 'text')
    .map(c => c.text)
    .join('\n');
  return text.slice(0, 12000) + (text.length > 12000 ? '\n[内容已截断]' : '');
};

// Lifecycle markers contain no prompts or reasoning; tool payloads stay in the native transcript.
export function traceRecorder(manager, runId) {
  let turn = 0;
  const opened = new Map();
  return event => {
    let id, kind, name, phase, parentId;
    if (event.type === 'agent_start' || event.type === 'agent_end') {
      id = 'loop';
      kind = 'loop';
      name = 'Agent loop';
      phase = event.type.endsWith('start') ? 'B' : 'E';
    } else if (event.type === 'turn_start' || event.type === 'turn_end') {
      if (event.type === 'turn_start') turn++;
      id = `turn:${turn}`;
      kind = 'turn';
      name = `Turn ${turn}`;
      parentId = 'loop';
      phase = event.type.endsWith('start') ? 'B' : 'E';
    } else if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') {
      id = `tool:${event.toolCallId}`;
      kind = 'tool';
      name = event.toolName;
      parentId = `turn:${turn}`;
      phase = event.type.endsWith('start') ? 'B' : 'E';
    } else return;
    const at = Date.now(),
      monotonic = performance.now();
    const row = {
      run_id: runId,
      id,
      kind,
      name,
      phase,
      parent_id: parentId,
      at,
      turn,
      ...(kind === 'tool' ? { call_id: event.toolCallId } : {}),
    };
    if (phase === 'B') opened.set(id, monotonic);
    else {
      if (opened.has(id)) row.duration_ms = Math.max(0, monotonic - opened.get(id));
      opened.delete(id);
      row.error = Boolean(
        event.isError || event.message?.stopReason === 'error' || event.message?.stopReason === 'aborted',
      );
    }
    manager.appendCustomEntry('q3-trace', row);
  };
}

export async function runTrace(path, runId) {
  if (!/^[0-9a-f-]{36}$/.test(runId || '')) throw new Error('Invalid run identity');
  let entries = [],
    found = false,
    truncated = false;
  // Bound retained entries and scan size even for long-lived main sessions.
  let scanned = 0,
    retained = 0;
  for await (const { entry } of reverseEntries(path)) {
    if (++scanned > 50000) {
      truncated = true;
      break;
    }
    if (entry.type === 'custom' && entry.customType === 'q3-run') {
      if (entry.data.run_id === runId) {
        found = true;
        break;
      }
      entries = [];
      retained = 0;
      truncated = false;
      continue;
    }
    if (entry.type === 'custom' && entry.customType === 'q3-trace' && entry.data.run_id === runId) {
      entries.push({ trace: entry.data });
    } else if (entry.type === 'message') {
      const m = entry.message,
        at = Date.parse(entry.timestamp);
      if (m.role === 'assistant') {
        const text = textOf(m.content);
        const calls = (m.content || [])
          .filter(c => c.type === 'toolCall')
          .map(c => ({ id: c.id, name: c.name, arguments: c.arguments }));
        entries.push({ message: { at, role: 'assistant', text, calls } });
      } else if (m.role === 'toolResult')
        entries.push({
          message: {
            at,
            role: 'tool',
            call_id: m.toolCallId,
            name: m.toolName,
            error: !!m.isError,
            text: textOf(m.content),
          },
        });
    }
    retained = entries.length;
    if (retained > 4000) {
      entries.pop();
      truncated = true;
    }
  }
  if (!found) return { events: [], messages: [], found: false, truncated };
  entries.reverse();
  return {
    events: entries.filter(e => e.trace).map(e => e.trace),
    messages: entries.filter(e => e.message).map(e => e.message),
    found,
    truncated,
  };
}
