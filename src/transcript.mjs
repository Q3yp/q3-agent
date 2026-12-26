import { open, stat, truncate } from 'node:fs/promises';
import { dirname } from 'node:path';
import { reverseEntries } from './jsonl.mjs';

export const labels = /^\[\[q3-input:[0-9a-f-]{36}\]\]\n?(?:\[\[q3-source:([^\]\r\n]+)\]\]\n)?/;
export const metadata = /^\[\[q3-meta:v1\]\]([^\n]*)\n/;
export function inputEnvelope(input) {
  const meta =
    input.context || input.received_at
      ? `[[q3-meta:v1]]${JSON.stringify({ received_at: input.received_at, context: input.context })}\n`
      : '';
  return `[[q3-input:${input.id}]]\n[[q3-source:${input.source}]]\n${meta}${input.content}`;
}
export const inputId = message => {
  const content =
    typeof message.content === 'string'
      ? message.content
      : (message.content || [])
          .filter(x => x.type === 'text')
          .map(x => x.text)
          .join('');
  return /^\[\[q3-input:([0-9a-f-]{36})\]\]/.exec(content)?.[1];
};

export const entryInputIds = entry =>
  entry.type === 'custom_message'
    ? [entry.details?.input_id].filter(Boolean)
    : entry.type === 'message' && entry.message.role === 'user'
      ? [inputId(entry.message)].filter(Boolean)
      : [];
export async function verifySession(path, checkpoint = {}) {
  let size;
  try {
    size = (await stat(path)).size;
  } catch (e) {
    if (e.code === 'ENOENT' && !checkpoint.bytes) return;
    throw e;
  }
  if (size < (checkpoint.bytes || 0)) throw new Error('Persisted session is shorter than its checkpoint');
  // Only trim an incomplete trailing record. Normal checkpoints never hash/read the transcript.
  const file = await open(path, 'r');
  let end = size;
  try {
    while (end > 0) {
      const start = Math.max(0, end - 65536),
        block = Buffer.alloc(end - start);
      await file.read(block, 0, block.length, start);
      const newline = block.lastIndexOf(10);
      if (newline >= 0) {
        end = start + newline + 1;
        break;
      }
      end = start;
    }
  } finally {
    await file.close();
  }
  if (end < (checkpoint.bytes || 0)) throw new Error('Checkpoint ends in an incomplete record');
  if (end < size) await truncate(path, end);
}

export async function durableCheckpoint(manager) {
  const path = manager.getSessionFile();
  const file = await open(path, 'r+');
  let bytes;
  try {
    await file.sync();
    bytes = (await file.stat()).size;
  } finally {
    await file.close();
  }
  if (process.platform !== 'win32') {
    const dir = await open(dirname(path), 'r');
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }
  return { bytes, leaf_id: manager.getLeafId() };
}

export function danglingCalls(manager) {
  const results = new Set();
  let calls = [],
    node = manager.getLeafEntry();
  while (node) {
    if (node.type === 'custom' && node.customType === 'q3-run') {
      return calls.map(call => ({ call, runId: node.data.run_id }));
    }
    if (node.type === 'message') {
      const m = node.message;
      if (m.role === 'toolResult') results.add(m.toolCallId);
      else if (m.role === 'assistant') {
        // pi-ai drops aborted/errored assistant messages when building provider requests;
        // appending a synthetic toolResult for them would leave an orphan role="tool" message.
        if (m.stopReason === 'aborted' || m.stopReason === 'error') return [];
        if (!calls.length) calls = (m.content || []).filter(c => c.type === 'toolCall' && !results.has(c.id));
        if (!calls.length) return [];
        // Once the tail assistant is found, only locate its owning run marker.
        break;
      } else return [];
    }
    node = node.parentId ? manager.getEntry(node.parentId) : undefined;
  }
  while (node) {
    if (node.type === 'custom' && node.customType === 'q3-run')
      return calls.map(call => ({ call, runId: node.data.run_id }));
    node = node.parentId ? manager.getEntry(node.parentId) : undefined;
  }
  return [];
}

export function toolResult(result) {
  if (result?.type === 'q3:pi-result') return result.value;
  return {
    content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }],
    details: result,
    isError: Boolean(result?.error),
  };
}

export function repairDangling(manager, receipts) {
  for (const { call, runId: originalRun } of danglingCalls(manager)) {
    const receipt = receipts.find(r => r.run_id === originalRun && r.call_id === call.id);
    const result =
      receipt?.state === 'committed'
        ? receipt.result
        : {
            error: receipt ? 'outcome_unknown' : 'not_executed',
            message: receipt
              ? 'Inspect the prior operation before continuing.'
              : 'No execution receipt exists for this call.',
          };
    const { content, details, isError } = toolResult(result);
    manager.appendMessage({
      role: 'toolResult',
      toolCallId: call.id,
      toolName: call.name,
      content,
      details,
      isError: !!isError,
      timestamp: Date.now(),
    });
  }
}

export async function inspectSession(path, runId, checkpoint) {
  await verifySession(path, checkpoint);
  let terminal;
  const entries = {};
  for await (const { entry } of reverseEntries(path)) {
    if (entry.type === 'custom' && entry.customType === 'q3-settled') {
      if (entry.data.run_id !== runId) break;
      terminal = entry.data;
    }
    if (entry.type === 'custom' && entry.customType === 'q3-run') break;
    for (const id of entryInputIds(entry)) entries[id] = entry.id;
  }
  return { entries, terminal };
}
