import { convertToLlm } from '@earendil-works/pi-coding-agent';
import { contentText, getCurrentTools, normalizeContext, toToolDeclaration } from '@earendil-works/pi-ai';

export function compactionSettings(model, tokenLimit, keepRecentTokens) {
  const window = model.contextWindow;
  const limit = tokenLimit ?? Math.min(800_000, Math.floor(window * 0.8));
  const recent = keepRecentTokens ?? Math.min(128_000, Math.floor(limit * 0.16));
  if (!(recent > 0 && recent < limit && limit < window)) {
    throw new RangeError('Expected 0 < keepRecentTokens < compactionTokenLimit < contextWindow');
  }
  return { enabled: true, reserveTokens: window - limit + 1, keepRecentTokens: recent };
}

const COMPACTION_INSTRUCTION = `Context compaction is active for this request. Submit a compact, structured work handover checkpoint by calling compact exactly once.
Keep the entire handover concise (under ~600 words of tight bullet points; never paste raw file dumps or long logs):
1. Goals & constraints: user objectives, read-only/scope boundaries, and confirmed preferences.
2. Confirmed facts & conclusions: verified findings that can be reused directly without re-checking, preserving exact file paths, line numbers, thread and run IDs, and versions.
3. Progress & checklist: completed items, in-progress items, and remaining TODOs.
4. Latest errors & blockers: preserve exact relevant error messages / exit codes verbatim rather than paraphrasing.
5. Immediate next step: the exact action to take when resuming.
Recent turns and tool outputs are retained verbatim separately by the runtime. Use only facts present in the conversation; call compact once and do not invoke other tools.`;

const FALLBACK_COMPACTION_SUMMARY =
  'Context was automatically compacted after earlier turns exceeded the context limit. Recent turns and tool outputs are retained verbatim below; ask for missing details when needed.';

function extractCompactionCandidate(response, toolName) {
  const content = Array.isArray(response?.content) ? response.content : [];
  const calls = content.filter(block => block.type === 'toolCall');
  const compactCall = calls.find(
    call => call.name === toolName && typeof call.arguments?.summary === 'string' && call.arguments.summary.trim(),
  );
  const text = contentText(content).trim();
  return { calls, compactCall, text };
}

function buildCompactOnlyRetryMessages(baseMessages, instruction, compactTool, hitLength) {
  const current = getCurrentTools(baseMessages);
  const toolsRemoved = current.filter(item => item.name !== compactTool.name).map(item => ({ name: item.name }));
  const hasCompact = current.some(item => item.name === compactTool.name);
  const retryPrompt = hitLength
    ? 'Task execution is paused for mandatory context compaction. Your previous attempt hit the output token limit. Keep reasoning minimal and immediately call `compact(summary=...)` once with a short bullet-point handover (or output the handover directly as plain text).'
    : 'Task execution is paused for mandatory context compaction. Do NOT retry failed tools or invoke any tool other than `compact`. Call `compact(summary=...)` once now with the concise handover summary (or output the handover directly as plain text).';
  const now = Date.now();
  return [
    ...baseMessages,
    {
      role: 'system',
      content: instruction,
      ...(toolsRemoved.length ? { toolsRemoved } : {}),
      ...(!hasCompact ? { toolsAdded: [toToolDeclaration(compactTool)] } : {}),
      timestamp: now,
    },
    {
      role: 'user',
      content: [{ type: 'text', text: retryPrompt }],
      timestamp: now,
    },
  ];
}

export function createCompaction(
  manager,
  checkpoint,
  instructions,
  beforeProvider = checkpoint,
  defaults = () => ({}),
  appendTime = () => [],
  onCompact = () => {},
) {
  let session,
    lastRequest,
    active = false;
  const tool = {
    name: 'compact',
    label: 'Compact context',
    description:
      'Submit a context checkpoint when the runtime explicitly requests compaction in a system instruction. Call only when that instruction is active. During normal task execution, calls are rejected. The summary must contain the facts needed to continue the conversation.',
    parameters: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          minLength: 1,
          description: 'A concise, self-contained handover checkpoint of the conversation.',
        },
      },
      required: ['summary'],
      additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(_callId, { summary }) {
      if (!active)
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'COMPACT_REJECTED: Compaction is inactive. This call was rejected and the session is unchanged. Continue the current task. Call compact only when the runtime explicitly requests compaction in a current system instruction.',
            },
          ],
          details: { error: 'compaction_not_requested' },
        };
      if (typeof summary !== 'string' || !summary.trim()) throw new Error('compact requires a non-empty summary');
      return {
        content: [{ type: 'text', text: 'Compaction checkpoint accepted.' }],
        details: { summary: summary.trim() },
      };
    },
  };

  function summaryMessages() {
    const projection = manager.buildSessionProjection();
    if (!lastRequest)
      return normalizeContext({
        systemPrompt: instructions,
        tools: session.state.tools.map(toToolDeclaration),
        messages: convertToLlm(projection.messages).filter(message => message.role !== 'system'),
      }).messages;
    // Brain revisions are projected afresh. Folding them into a summary would revive superseded notes.
    const branch = manager.getBranch();
    const index = branch.findIndex(entry => entry.id === lastRequest.leafId);
    const newerIds = new Set(branch.slice(index + 1).map(entry => entry.id));
    const newerMessages = projection.entries
      .filter(entry => newerIds.has(entry.sourceEntry.id))
      .flatMap(entry => entry.messages);
    const messages = lastRequest.context.messages.filter(
      m => !(m.role === 'user' && m.content[0]?.text?.startsWith('[[q3-brain:v1]]')),
    );
    return [...messages, ...convertToLlm(newerMessages)];
  }

  async function summarize(event, ctx) {
    await beforeProvider();
    const model = lastRequest?.model || ctx.model;
    const baseInstruction = COMPACTION_INSTRUCTION;
    const instruction =
      baseInstruction + (event.customInstructions ? `\nAdditional focus: ${event.customInstructions}` : '');
    const baseMessages = [...summaryMessages(), ...convertToLlm(appendTime())];
    const requestOptions = {
      ...lastRequest?.options,
      signal: event.signal,
      maxTokens: Math.min(model.maxTokens > 0 ? model.maxTokens : 65536, 65536),
      sessionId: lastRequest?.options?.sessionId || manager.getSessionId(),
      cacheRetention: lastRequest?.options?.cacheRetention || 'short',
    };
    active = true;
    try {
      const firstMessages = [...baseMessages, { role: 'system', content: instruction, timestamp: Date.now() }];
      const first = await ctx.modelRegistry
        .streamSimple(model, { messages: firstMessages }, requestOptions)
        .result();
      event.signal.throwIfAborted();
      if (first.stopReason === 'error' || first.stopReason === 'aborted') {
        throw new Error(first.errorMessage || `Compaction response ended with ${first.stopReason}`);
      }
      const firstCandidate = extractCompactionCandidate(first, tool.name);
      let summary = '';
      let usage = first.usage;
      if (first.stopReason !== 'length' && firstCandidate.compactCall) {
        summary = (await tool.execute(firstCandidate.compactCall.id, firstCandidate.compactCall.arguments)).details
          .summary;
      } else {
        // Retry with only `compact` declared and an explicit user turn so a prior tool error
        // or weak mid-conversation system message cannot trap the session in repeated failures.
        const retryMessages = buildCompactOnlyRetryMessages(
          baseMessages,
          instruction,
          tool,
          first.stopReason === 'length',
        );
        const second = await ctx.modelRegistry
          .streamSimple(model, { messages: retryMessages }, requestOptions)
          .result();
        event.signal.throwIfAborted();
        if (second.stopReason === 'error' || second.stopReason === 'aborted') {
          throw new Error(second.errorMessage || `Compaction response ended with ${second.stopReason}`);
        }
        usage = second.usage || first.usage;
        const secondCandidate = extractCompactionCandidate(second, tool.name);
        if (secondCandidate.compactCall) {
          summary = (await tool.execute(secondCandidate.compactCall.id, secondCandidate.compactCall.arguments))
            .details.summary;
        } else if (secondCandidate.text) {
          summary = secondCandidate.text;
        } else if (firstCandidate.compactCall) {
          summary = (await tool.execute(firstCandidate.compactCall.id, firstCandidate.compactCall.arguments))
            .details.summary;
        } else if (!firstCandidate.calls.length && firstCandidate.text) {
          summary = firstCandidate.text;
        } else {
          summary = FALLBACK_COMPACTION_SUMMARY;
        }
      }
      const scope = defaults();
      const sections = [summary];
      if (Object.keys(scope).length) {
        sections.push('Current task scope:\n' + JSON.stringify(scope));
      }
      return {
        compaction: {
          summary: sections.join('\n\n'),
          firstKeptEntryId: event.preparation.firstKeptEntryId,
          tokensBefore: event.preparation.tokensBefore,
          usage,
        },
      };
    } finally {
      active = false;
    }
  }

  return {
    tool,
    extension(pi) {
      pi.on('session_before_compact', summarize);
      pi.on('session_compact', async () => {
        lastRequest = undefined;
        onCompact();
        await checkpoint();
      });
    },
    bind(agentSession) {
      session = agentSession;
      const stream = session.agent.streamFunction;
      session.agent.streamFunction = (model, context, options) => {
        lastRequest = { model, context: structuredClone(context), options, leafId: manager.getLeafId() };
        return stream(model, context, options);
      };
    },
  };
}
