# q3-agent

在 Node.js 应用里运行一个长期主会话和多个可复用的 worker。底层使用 [Pi](https://github.com/earendil-works/pi) 的原生执行循环和会话文件。调度器负责持久化收件箱、并发、任务依赖、结果回传和中断恢复。

主会话和 worker 默认启用 Pi 原生的 `read`、`bash`、`edit`、`write`。业务工具由宿主注册。主会话可以从用户纠正和已完成任务中学习，定期复盘并修订长期记忆。

**从 0.2.x 升级时请留意权限。** 原生工具使用宿主进程的本机权限，能读写文件、执行命令。工作目录不提供沙箱隔离。要保留原先只使用内置协作能力和宿主工具的行为，请给 `openAgent` 传入 `nativeTools: false`。

## 两分钟跑通

要求 Node.js 24.22.1 或更高版本。使用 Node 自带的 SQLite，无需额外数据库服务。

```sh
git clone https://github.com/Q3yp/q3-agent.git
cd q3-agent
npm ci
npm run demo
```

[离线示例](examples/offline.mjs) 通过 Pi 的模拟模型派发一道加法题。worker 调用示例注册的 `sum`，用 `report_result` 汇报，主会话收到结果后输出 42。无需模型密钥。每次示例都使用新的临时目录。

运行 `npm run demo:brain` 可以查看[持续进化示例](examples/evolution.mjs)。它用预设模型输出演示偏好更新、自动复盘、重启读取和回滚，方便检查实际写入的版本。

## 在应用里使用

```sh
npm install github:Q3yp/q3-agent#v0.3.1
```

以下示例使用支持流式工具调用的 OpenAI Chat Completions 兼容服务。`baseUrl` 填服务根地址，通常以 `/v1` 结尾。模型请求按接入方的服务计费。

```js
import { openAgent } from 'q3-agent';

const agent = await openAgent({
  directory: './.q3-agent',
  baseUrl: process.env.LLM_BASE_URL,
  apiKey: process.env.LLM_API_KEY,
  model: process.env.LLM_MODEL,
  instructions: '用中文回答，标明仍待核实的结论。',
  concurrency: 3,
  onEvent(event) {
    if (event.kind === 'settled') {
      console.log(event.thread_id, event.status, event.error || event.latest_result);
    }
  },
});

try {
  agent.send('请分别从性能和可维护性角度分析把缓存放在进程内的取舍。');
  const threads = await agent.waitForIdle();
  console.log(threads.find(t => t.id === 'main'));
} finally {
  await agent.close();
}
```

兼容接口默认按 **1,000,000 tokens** 的上下文窗口管理会话，约 800,000 tokens 时触发压缩，保留最近约 128,000 tokens。主会话和 worker 的单次输出上限 `maxTokens` 默认为 **384,000 tokens**。Pi 会根据剩余上下文调低请求上限。若服务端支持的窗口或输出上限较小，请按实际限制设置 `contextWindow` 和 `maxTokens`。

传入原生 Pi `provider` 时沿用所选模型声明的上下文窗口和输出上限，省略 `model` 时选用该 Provider 的首个模型。`compactionTokenLimit` 默认取窗口的 80%，最多 800000。`keepRecentTokens` 默认取压缩阈值的 16%，最多 128000。

## 持续进化

设计参考 [Q3-harness 的 Brain 和 Dream](https://github.com/Q3yp/Q3-harness#bounded-memory-and-dream)。主会话可以在对话中学习。Dream 在独立上下文中复盘，把重复的经验合并，修正误判，删除失效的结论。两种路径都只修改当前目录的记忆，不修改模型权重、源码、权限或宿主指令。

### Constitution 与主会话记忆

主会话和 Dream 的系统提示词共用一份 [Master Constitution](constitution/CONSTITUTION.md)。它保留了 [Q3-harness 原版](https://github.com/Q3yp/Q3-harness/blob/99247045c5c64f39c6eb125b109272c2bc903ad4/packages/provider-core/src/server/forkRuntimeInstructions.ts#L109-L203) 的概览和七节正文，覆盖核心价值观、意图理解、价值权衡、协作边界、指令原则、更新判断和记忆分层。派工与记忆操作使用 q3-agent 的接口。[原版许可](constitution/LICENSE)

首次启用持续进化时，q3-agent 在状态目录下创建 `constitution/CONSTITUTION.md`。你可以直接编辑这份文件，主会话和 Dream 在下次运行时重新读取。文件缺失或留空时使用随包模板。同一模板版本下重启会保留编辑，模板版本升级时会同步新版正文。worker 不会收到这份系统指令。记忆接口和 Dream 无法改写它，文件工具的访问权限由宿主环境决定。

默认启用。主会话可以调用 `update_brain` 暂存修改，正常结束时才提交。失败、取消或输出截断会丢弃草稿。当前记忆作为可修订的参考资料随主会话请求发送，不写入系统提示词，也不自动发给 worker。宿主可以设置 `evolution: false` 关闭这套功能，此时 `agent.brain` 为 `null`，已有数据保留。

五个 Markdown 分区以版本快照保存在 `state.sqlite`。应用可直接用 `agent.brain` 查看和编辑。

| 分区 | 应记录的内容 |
| --- | --- |
| `SOUL.md` | 长期身份和协作定位 |
| `AGENT.md` | 跨任务的判断标准、分工和取舍 |
| `USER.md` | 用户重视什么，如何判断质量 |
| `INTERACTIONS.md` | 用户明确指定的沟通、协作和路由偏好 |
| `MEMORY.md` | 可重新评估的经验，包括不同模型实际表现 |

`MEMORY.md` 最多 200 行、25 KiB，其他分区各 32 KiB，合计 64 KiB。一次修改超限时整次拒绝。保留最近 100 个有变化的版本。版本 0 代表空白初始状态。回滚会生成新版本，保留既有会话记录。

```js
const { revision } = agent.brain.read();
const edit = agent.brain.update(
  { 'INTERACTIONS.md': '交付时先给结论，再附证据。' },
  { expectedRevision: revision, reason: '用户确认的交付格式' },
);
console.log(agent.brain.history());
console.log(agent.brain.read(edit.revision));
agent.brain.restore(revision);
```

每次只提交需要替换的分区，传入空字符串可清空某个分区。传 `expectedRevision` 可以避免覆盖其他修改。主会话提交时若底稿已变化，`settled` 事件会报告 `brain.conflict`。

### 手动或自动复盘

```js
const pass = await agent.dream('复查最近被纠正的派工选择');
console.log(pass.summary, pass.revision);
```

聊天入口也可以用 `agent.send('/dream 复查派工选择', { id: messageId })`，返回复盘 ID。用 `agent.stop(id)` 取消。命令不会进入主会话历史。`onEvent` 会收到 `kind: 'dream'` 的运行和结束事件。`agent.brain.status()` 返回待复盘的 worker 数量和最近一次复盘状态。

从 v0.2.1 起，自动复盘默认开启，会额外调用模型。只想手动复盘时，在 `openAgent` 中传入 `evolution: { autoDream: false }`。

- 默认有 5 个不同的 worker 成功完成任务后，调度器会在空闲时启动首次复盘。后续自动复盘还需距上次成功复盘至少 24 小时。可通过 `evolution.minTasks` 和 `evolution.intervalMs` 调整。手动复盘可以跳过数量和时间限制。同一个目录同时只运行一次复盘。
- 同一轮内每个 worker 只计一次，且须有覆盖最新输入的 `completed` 报告。聊天、进度、受阻或失败不会增加计数。复盘开始后仍可继续派工，新结果留到下一轮。
- 默认使用主模型，也可通过 `evolution.model` 选择同一 Provider 下的模型。复盘会把当前记忆、上次成功复盘以来的用户和派工消息、回复、报告、模型与工具调用统计发给该模型。首次复盘会读取已有目录中的历史。不会发送原始工具参数、工具返回块或图片，但消息和回复可能包含其中的内容。
- Dream 只能提交记忆修订。长历史会按上下文分批处理，可能产生多次模型请求。若任何一批失败、被取消或遇到并发修改，整轮都不提交，已完成的任务仍待复盘。可手动重试，或等新的 worker 成功完成后再自动复盘。

## 调度

一个目录对应一个协作空间，包含一个 `main` 和任意多个 worker。主会话可以直接回答或调用 `delegate`。宿主也可以直接派工，结果同样会进入主会话。

```js
const first = agent.delegate({ message: '列出方案 A 的前提和成本。' });
const second = agent.delegate({ message: '列出方案 B 的前提和成本。' });
const review = agent.delegate({
  message: '对照两份结果，列出影响选择的关键差异。',
  depends_on: [first.thread_id, second.thread_id],
});
agent.delegate({ thread_id: review.thread_id, message: '补充迁移成本。' });
await agent.waitForIdle();
```

- 每个会话同时只运行一次。`concurrency` 默认允许 5 个 worker 并发，主会话单独运行。等待依赖的 worker 处于 `blocked_deps`，不占执行名额。上游完成后，调度器把各自的结果随任务交给下游。
- 运行中的输入按到达顺序在 Pi 的下一次可用边界通过 `steer` 交付。每批最多 50 条，同一会话上一批写入检查点后再交付下一批。独立消息即使文字相同也会保留。
- `report_progress` 在 worker 继续执行时通知主会话。`report_result` 在本轮结束时交付，且必须覆盖最新已应用的输入。缺少有效报告时会提醒一次，仍缺失则标为 `needs_review`。报告为 `blocked` 或 `needs_review` 时会话进入 `needs_input`，下游继续等待。
- 依赖失败或取消会通知主会话。可向原 worker 追加指令，或用 `depends_on: []` 显式解除等待。连续执行失败达到 `failureLimit`（默认 3）后，该 worker 进入 `blocked`，可以归档并新建 worker。
- `waitForIdle()` 等到当前没有运行中或可立即启动的任务，返回会话列表。仍在等待依赖或补充信息的任务会保留原状态。调用方应检查 `status` 和 `error`。

## 注册工具与角色

`cwd` 指定主会话和 worker 共用的工作目录，默认取调用 `openAgent` 时的 `process.cwd()`。`directory` 用于保存会话和调度状态。启用原生工具不会加载本机 Pi 扩展、技能或项目指令。Dream 只提供 `consolidate_brain`。

`mainTools` 和 `workerTools` 分别为主会话和 worker 添加工具。宿主提供同名工具时，该角色使用宿主实现。宿主工具默认串行执行。仅为可以安全并行的工具设置 `parallel: true`。设置 `deferred: true` 后，模型通过 `search_tools` 按名称、分类或中英文关键词发现并激活它。

```js
const workerTools = [{
  name: 'lookup',
  description: '按编号查询记录。',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
    additionalProperties: false,
  },
  parallel: true,
  deferred: true,
  category: 'records',
  keywords: ['编号', 'record'],
  async execute({ id }, { threadId, runId, callId, signal }) {
    return records.lookup(id, { threadId, runId, callId, signal });
  },
}];

const profiles = {
  analyst: { instructions: '说明每个结论对应的记录编号。', tools: ['lookup'] },
};
```

将 `workerTools` 和 `profiles` 传入 `openAgent`。示例中的 `records` 由应用提供。工具返回字符串或可序列化的 JSON，抛出异常或返回带 `error` 的对象表示失败。请将 `signal` 传给可取消的操作。

主会话可以用 `define_agent` 和 `delete_agent` 管理自定义角色，用 `configure_worker` 调整单个会话的指令。`workerInstructions` 只发给 worker。宿主定义的角色只读。创建会话时复制角色配置，可选 `model` 指定同一 Provider 的另一模型。省略 `tools` 表示允许全部已注册的 worker 工具。指定列表时，原生工具和宿主工具都受列表限制，空数组只保留汇报和压缩能力。角色用于分工，宿主负责每次调用的鉴权和外部操作的幂等性。

## 会话与恢复

| 调用 | 行为 |
| --- | --- |
| `agent.send(text, { id, images })` | 向主会话入队，返回输入 ID。可选 `id` 用于外部消息去重。`images` 使用 Pi 的图片内容块。 |
| `agent.list()` | 获取各会话的目标、状态、依赖、最新结果和错误。 |
| `agent.stop(threadId)` | 停止指定会话，省略 ID 时停止主会话。已提交的操作仍然有效。 |
| `agent.archive(id)` / `agent.restore(id)` | 归档或恢复非活跃 worker。恢复后再次派工才会运行。 |
| `await agent.history(id, { before, limit, tools })` | 从最近一页向前读取会话，默认每页 50 条。传入上一页的 `before` 继续读取。 |
| `await agent.historyItem(id, cursor)` | 按消息的 `cursor` 读取完整内容，包括分页时截短的工具输出。 |
| `await agent.trace(id, runId)` | 查询指定轮次的模型消息、工具调用和耗时。`run_id` 来自 `onEvent`。 |
| `await agent.close()` | 中断正在执行的任务，等待退出并释放目录。下次打开会继续未完成工作。 |

`onEvent` 接收 `started`、`stream`、`tool`、`settled` 和 `dream` 事件。`stream.content` 是截至当前的文本快照。`settled` 包含执行结果和状态，正常结束时还包括调用、并行、压缩等统计。

`state.sqlite` 保存调度状态、输入和工具回执。`sessions/<id>/session.jsonl` 保存 Pi 原生会话。启动时按检查点核对输入和中断的工具调用。已提交的回执可补回历史，执行结果未知时标为 `outcome_unknown`，调度器不会自动重放该次工具调用。外部写操作仍需由宿主核对实际结果。

同一目录同时只能有一个调度器。独立用户或不同信任域应使用不同的受保护目录。会话、工具参数和返回值会在本地以明文保存，活跃会话之间会共享任务目标摘要。请勿将状态目录提交到版本控制。
