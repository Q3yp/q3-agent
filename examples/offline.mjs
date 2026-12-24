import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { openAgent } from 'q3-agent';

const model = fauxProvider();
const call = (name, args) => reply(fauxToolCall(name, args), { stopReason: 'toolUse' });

function respond({ messages }) {
  model.appendResponses([respond]);
  const last = messages.findLast(
    m => m.role === 'toolResult' || (m.role === 'user' && m.content[0]?.text?.startsWith('[[q3-input:')),
  );
  const text = last.content[0].text;
  if (last.isError) throw new Error(text);
  if (last.toolName === 'delegate') return reply('已派出计算任务。');
  if (last.toolName === 'sum') return call('report_result', { outcome: 'completed', summary: `总数为 ${text}。` });
  if (last.toolName === 'report_result') return reply('');
  if (text.includes('[[q3-source:worker_result]]')) {
    return reply(JSON.parse(text.split('\n').at(-1)).summary);
  }
  if (text.includes('[[q3-source:delegate]]')) return call('sum', { values: [17, 25] });
  return call('delegate', { name: 'calculator', message: '计算 17 与 25 的和。' });
}

model.setResponses([respond]);
const directory = await mkdtemp(join(tmpdir(), 'q3-demo-'));
const agent = await openAgent({
  provider: model.provider,
  directory,
  profiles: { calculator: { instructions: '核对输入数字。', tools: ['sum'] } },
  workerTools: [
    {
      name: 'sum',
      description: 'Add a list of numbers.',
      parameters: {
        type: 'object',
        required: ['values'],
        properties: { values: { type: 'array', items: { type: 'number' } } },
      },
      execute: ({ values }) => values.reduce((sum, n) => sum + n, 0),
    },
  ],
  onEvent(event) {
    if (event.kind === 'tool' && event.status === 'running') console.log(event.thread_id, event.name);
    if (event.kind === 'settled') console.log(event.thread_id, event.status, event.error || event.latest_result);
  },
});

try {
  agent.send('请把 17 和 25 加起来。');
  await agent.waitForIdle();
  console.log('Session directory', directory);
} finally {
  await agent.close();
}
