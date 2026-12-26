import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { compactionSettings } from './compaction.mjs';

export async function createModels(root, options) {
  const { provider, baseUrl, apiKey, model, contextWindow = 1_000_000, maxTokens = 384_000 } = options;
  const modelRuntime = await ModelRuntime.create({
    authPath: join(root, 'auth.json'),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  if (provider) {
    modelRuntime.registerNativeProvider(provider);
  } else {
    if (!model || !baseUrl || !apiKey) throw new Error('Supply model, baseUrl and apiKey, or a Pi provider');
    modelRuntime.registerProvider('q3', {
      baseUrl,
      api: 'openai-completions',
      apiKey,
      models: [
        {
          id: model,
          name: model,
          reasoning: false,
          input: ['text', 'image'],
          contextWindow,
          maxTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          compat: {
            supportsDeveloperRole: false,
            supportsStore: false,
            supportsMidConvoSystemMessages: true,
            maxTokensField: 'max_tokens',
          },
        },
      ],
    });
  }
  const providerId = provider?.id ?? 'q3';
  const defaultId = model ?? modelRuntime.getModels(providerId)[0]?.id;
  function select(id = defaultId) {
    const selected = modelRuntime.getModel(providerId, id);
    if (!selected) throw new Error(`Unknown model ${id} for provider ${providerId}`);
    compactionSettings(selected, options.compactionTokenLimit, options.keepRecentTokens);
    return selected;
  }
  select();
  return { modelRuntime, select };
}
