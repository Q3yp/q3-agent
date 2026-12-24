import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage as reply, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { openAgent } from 'q3-agent';

const model = fauxProvider();
const call = (name, args) => reply(fauxToolCall(name, args), { stopReason: 'toolUse' });
const directory = await mkdtemp(join(tmpdir(), 'q3-brain-'));
const options = {
  directory,
  provider: model.provider,
  evolution: { autoDream: true, minTasks: 1 },
  onEvent(event) {
    if (event.kind === 'dream') console.log('Dream', event.status, event.summary ?? event.error ?? '');
  },
};

model.setResponses([
  call('update_brain', {
    changes: { 'INTERACTIONS.md': '进度汇报先给结论，再列依据。' },
    reason: '用户明确了汇报顺序。',
  }),
  reply('好的。'),
  call('report_result', { outcome: 'completed', summary: '合计 42，依据为 17 + 25。' }),
  reply('已核对。'),
  reply('合计 42。依据为 17 + 25。'),
  ({ messages }) => {
    const { activity, files } = JSON.parse(messages.at(-1).content);
    console.log('复盘涉及的执行轮次', activity.length);
    return call('consolidate_brain', {
      changes: { 'INTERACTIONS.md': files['INTERACTIONS.md'].replace('进度汇报', '汇报') },
      reason: '用户对进度和最终汇报都明确了相同的顺序，合并为一条。',
    });
  },
]);

const agent = await openAgent(options);
try {
  agent.send('以后进度和最终汇报都先给结论，再列依据。');
  await agent.waitForIdle();
  agent.delegate({ message: '核对 17 加 25 的结果。' });
  await agent.waitForIdle();
  console.log('版本历史', agent.brain.history());
} finally {
  await agent.close();
}

const reopened = await openAgent(options);
try {
  console.log('重启后', reopened.brain.read().files['INTERACTIONS.md']);
  reopened.brain.restore(1);
  console.log('回滚后', reopened.brain.read().files['INTERACTIONS.md']);
} finally {
  await reopened.close();
}
