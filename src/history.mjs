import { reverseEntries, entryAt } from './jsonl.mjs';
import { inputId, labels, metadata } from './transcript.mjs';

function publicInput(text) {
  const match = labels.exec(text);
  if (!match) return text;
  return text.slice(match[0].length).replace(metadata, '');
}
function inputSource(text) {
  const match = labels.exec(text);
  return match?.[1] || null;
}
function displayHistory(entries, worker = false) {
  const rows = [];
  for (const e of entries) {
    const base = { entry_id: e.id, created_at: e.timestamp };
    if (e.type === 'compaction') {
      rows.push({ ...base, role: 'compaction', content: '上下文已压缩，之前的对话记录仍然保留。' });
      continue;
    }
    if (e.type === 'custom_message' && e.customType === 'agent-presence')
      rows.push({ ...base, role: 'system', content: e.content });
    if (e.type !== 'message') continue;
    const m = e.message;
    if (m.role === 'assistant') {
      const content = (m.content || [])
        .filter(c => c.type === 'text')
        .map(c => c.text)
        .join('');
      if (content)
        rows.push({
          ...base,
          entry_id: e.id + ':text',
          message_id: String(m.timestamp),
          role: 'assistant',
          content,
        });
      if (worker)
        for (const [i, c] of (m.content || []).entries()) {
          if (c.type === 'toolCall')
            rows.push({
              ...base,
              entry_id: e.id + ':' + i,
              position: i + 1,
              role: 'tool',
              tool_name: c.name,
              content: JSON.stringify(c.arguments, null, 2),
              phase: 'call',
            });
        }
    }
    if (worker && m.role === 'toolResult')
      rows.push({
        ...base,
        role: 'tool',
        tool_name: m.toolName,
        phase: m.isError ? 'error' : 'result',
        content: (m.content || [])
          .filter(c => c.type === 'text')
          .map(c => c.text)
          .join('\n'),
      });
  }
  return rows;
}

function position(value) {
  const match = /^(\d+)\.(\d+)$/.exec(value || '');
  if (!match || !match.slice(1).every(x => Number.isSafeInteger(Number(x))))
    throw new Error('Invalid history position');
  return match.slice(1).map(Number);
}
function project(entry, offset, worker) {
  let rows;
  if (entry.type === 'message' && entry.message.role === 'user') {
    const m = entry.message,
      id = inputId(m);
    const text =
      typeof m.content === 'string'
        ? m.content
        : (m.content || [])
            .filter(c => c.type === 'text')
            .map(c => c.text)
            .join('\n');
    const content = publicInput(text);
    const source = inputSource(text);
    rows = [{ role: 'user', content, input_id: id, ...(source ? { source } : {}), created_at: entry.timestamp }];
  } else rows = displayHistory([entry], worker);
  return rows.map((row, part) => ({
    ...row,
    id: row.input_id || `${offset}.${part}`,
    cursor: `${offset}.${part}`,
  }));
}
export async function historyPage(path, { before, limit = 50, worker = false } = {}) {
  limit = Math.min(100, Math.max(1, Number(limit) || 50));
  const [offset, part] = before ? position(before) : [Infinity, Infinity];
  const found = [];
  if (before && part > 0)
    found.push(
      ...project(await entryAt(path, offset), offset, worker)
        .slice(0, part)
        .reverse(),
    );
  for await (const record of reverseEntries(path, offset)) {
    found.push(...project(record.entry, record.offset, worker).reverse());
    if (found.length > limit) break;
  }
  const more = found.length > limit,
    rows = found.slice(0, limit).reverse();
  for (const row of rows)
    if (row.role === 'tool' && row.content.length > 12000) {
      row.content = row.content.slice(0, 12000);
      row.truncated = true;
    }
  return { items: rows, before: more ? rows[0].cursor : null, has_more: more };
}
export async function historyItem(path, id, worker) {
  const [offset, part] = position(id);
  const row = project(await entryAt(path, offset), offset, worker)[part];
  if (!row) throw new Error('History entry not found');
  return { content: row.content };
}
