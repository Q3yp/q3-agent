function tokenizeSearchText(text) {
  const lowered = String(text || '').toLowerCase();
  const tokens = new Set();
  for (const m of lowered.matchAll(/[a-z0-9_]+/g)) {
    tokens.add(m[0]);
    for (const part of m[0].split('_')) if (part) tokens.add(part);
  }
  for (const m of lowered.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    tokens.add(run);
    for (const ch of run) tokens.add(ch);
    for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
  }
  return tokens;
}

function buildDeferredSearchIndex(tools) {
  return tools.map(tool => {
    const { name } = tool;
    const props = tool.parameters?.properties || {};
    const paramTerms = Object.keys(props);
    const actionEnum = Array.isArray(props.action?.enum) ? props.action.enum : [];
    const summary = tool.summary || tool.description.split('\n')[0].slice(0, 180);
    const category = tool.category || 'other';
    const categoryLabel = tool.category_label || category;
    const keywords = [
      ...new Set(
        [...(tool.keywords ?? []), ...actionEnum, ...paramTerms].map(x => String(x || '').trim()).filter(Boolean),
      ),
    ];
    const text =
      `${name} ${category} ${categoryLabel} ${summary} ${tool.description || ''} ${keywords.join(' ')}`.toLowerCase();
    return {
      name,
      category,
      category_label: categoryLabel,
      summary,
      keywords,
      text,
      nameTokens: tokenizeSearchText(`${name} ${category} ${categoryLabel}`),
      keywordTokens: tokenizeSearchText(keywords.join(' ')),
      bodyTokens: tokenizeSearchText(`${summary} ${tool.description || ''}`),
    };
  });
}

function searchDeferredCatalog(index, { query = '', category = '', limit = 5 } = {}) {
  const cat = String(category || '')
    .trim()
    .toLowerCase();
  const q = String(query || '')
    .trim()
    .toLowerCase();
  let pool = index;
  if (cat) {
    pool = index.filter(
      entry => entry.category.toLowerCase() === cat || entry.category_label.toLowerCase().includes(cat),
    );
  }
  if (!q) {
    return pool.slice(0, limit);
  }
  const qTerms = q.split(/[\s,，、/]+/).filter(Boolean);
  const qTokens = tokenizeSearchText(q);
  const scored = [];
  for (const entry of pool) {
    let score = 0;
    if (entry.name.toLowerCase() === q) score += 100;
    else if (entry.name.toLowerCase().includes(q)) score += 35;
    if (entry.text.includes(q)) score += 20;
    for (const term of qTerms) {
      if (entry.name.toLowerCase().includes(term)) score += 16;
      if (entry.keywords.some(k => k.toLowerCase() === term)) score += 14;
      else if (entry.keywords.some(k => k.toLowerCase().includes(term))) score += 8;
      if (entry.summary.toLowerCase().includes(term)) score += 10;
      else if (entry.text.includes(term)) score += 5;
    }
    for (const tok of qTokens) {
      const w = tok.length >= 2 ? 2.0 : 0.4;
      if (entry.nameTokens.has(tok)) score += 3.0 * w;
      if (entry.keywordTokens.has(tok)) score += 2.2 * w;
      if (entry.bodyTokens.has(tok)) score += 1.2 * w;
    }
    if (score > 0) scored.push({ score, entry });
  }
  scored.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
  const topScore = scored[0]?.score || 0;
  const minScore = topScore >= 10 ? topScore * 0.25 : 0;
  return scored
    .filter(item => item.score >= minScore)
    .slice(0, limit)
    .map(item => item.entry);
}

function restoreLoadedTools(manager, deferredSet) {
  const loaded = new Set();
  if (!deferredSet.size) return loaded;
  const branch = manager.getBranch();
  let startIndex = 0;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    if (branch[i].type === 'compaction') {
      startIndex = i + 1;
      break;
    }
  }
  for (let i = startIndex; i < branch.length; i += 1) {
    const entry = branch[i];
    if (entry.type !== 'message') continue;
    const m = entry.message;
    if (m.role === 'toolResult' && m.toolName === 'search_tools' && !m.isError) {
      const names = m.details?.loaded;
      if (Array.isArray(names)) {
        for (const name of names) if (deferredSet.has(name)) loaded.add(name);
      }
    }
  }
  return loaded;
}

export function discovery(tools, manager, getSession, metrics) {
  const deferred = tools.filter(t => t.deferred);
  if (!deferred.length) return;
  const deferredSet = new Set(deferred.map(t => t.name));
  const loaded = restoreLoadedTools(manager, deferredSet);
  const deferredSearchIndex = buildDeferredSearchIndex(deferred);
  const initial = tools.filter(t => !t.deferred || loaded.has(t.name)).map(t => t.name);
  const tool = {
    name: 'search_tools',
    label: 'search_tools',
    description:
      'Search and activate deferred tools by Chinese/English keywords (`query`), domain `category`, or exact `names`. Matching tools are activated immediately so their full parameter schemas are available on the next turn. Call with no arguments to browse all deferred categories and tool names.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Keywords describing the needed capability.',
        },
        category: {
          type: 'string',
          minLength: 1,
          maxLength: 40,
          description: 'Category from the tool catalog.',
        },
        names: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: 120 },
          minItems: 1,
          maxItems: 20,
          description: 'Optional exact tool names to activate directly.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 15,
          description: 'Maximum matched tools to return/activate for query/category search (default 5).',
        },
        activate: {
          type: 'boolean',
          description:
            'Whether to immediately activate matched tools (default true). Set false to preview matches without loading schemas.',
        },
      },
      additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(_callId, args) {
      metrics.load_tools_calls += 1;
      const requestedNames = Array.isArray(args?.names) ? args.names : [];
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      const category = typeof args?.category === 'string' ? args.category.trim() : '';
      const limit = Number.isFinite(Number(args?.limit))
        ? Math.min(15, Math.max(1, Math.floor(Number(args.limit))))
        : 5;
      const shouldActivate = args?.activate !== false;
      const session = getSession();
      const activeNow = new Set(session.getActiveToolNames());
      const loaded = [];
      const alreadyActive = [];
      const unknown = [];
      const matches = [];

      if (!requestedNames.length && !query && !category) {
        const catalog = deferredSearchIndex.map(entry => ({
          name: entry.name,
          category: entry.category,
          category_label: entry.category_label,
          summary: entry.summary,
          active: activeNow.has(entry.name),
        }));
        const payload = {
          loaded: [],
          already_active: [],
          unknown: [],
          catalog,
          note: 'Pass query, category, or names to activate specific tools.',
        };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], details: payload, isError: false };
      }

      const toActivate = [];
      for (const rawName of requestedNames) {
        const name = typeof rawName === 'string' ? rawName.trim() : '';
        if (!name || !deferredSet.has(name)) {
          if (name) unknown.push(name);
          continue;
        }
        if (shouldActivate) toActivate.push(name);
        else matches.push({ name, active: activeNow.has(name) });
      }
      if (query || category) {
        const found = searchDeferredCatalog(deferredSearchIndex, { query, category, limit });
        for (const entry of found) {
          matches.push({
            name: entry.name,
            category: entry.category,
            summary: entry.summary,
            active: activeNow.has(entry.name) || shouldActivate,
          });
          if (shouldActivate) toActivate.push(entry.name);
        }
      }
      for (const name of [...new Set(toActivate)]) {
        if (activeNow.has(name)) {
          alreadyActive.push(name);
          continue;
        }
        activeNow.add(name);
        loaded.push(name);
        if (!metrics.loaded_deferred_tools.includes(name)) {
          metrics.loaded_deferred_tools.push(name);
        }
      }
      if (loaded.length) {
        session.setActiveToolsByName([...activeNow]);
      }
      const payload = {
        loaded,
        already_active: alreadyActive,
        unknown,
        ...(matches.length ? { matches } : {}),
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        details: payload,
        isError: loaded.length === 0 && alreadyActive.length === 0 && matches.length === 0 && unknown.length > 0,
      };
    },
  };
  return { tool, initial };
}
