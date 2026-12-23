// Subscription models from Orca's agent models catalog. Keep efforts provider-specific.
export const FABLE = 'claude/claude-fable-5-2';
export const ASTRA = 'codex/gpt-6.3-astra';
export const OPUS = 'claude/claude-opus-5-5';
export const OPUS_5_6 = 'claude/claude-opus-5-6';
export const SONNET = 'claude/claude-sonnet-5-5';
export const SONNET_5_6 = 'claude/claude-sonnet-5-6';
export const LUNA = 'codex/gpt-6-luna';
export const SOL = 'codex/gpt-6.2-sol';
export const HELIUM = 'antigravity/gemini-helium';
export const CURSOR_HELIUM = 'cursor/gemini-helium';
export const NEON = 'antigravity/gemini-4-neon';
export const HYDROGEN = 'antigravity/gemini-4-hydrogen';
export const CURSOR = 'cursor/default';
export const DEEPSEEK_FREE = 'opencode/deepseek-v4.1-flash-free';

const models = {};
function add(agent, pool, efforts, defaultEffort, names) {
  for (const model of names.split(' ')) {
    models[agent + '/' + model] = Object.freeze({
      agent,
      model,
      pool,
      efforts: Object.freeze(efforts ? efforts.split(' ') : [null]),
      defaultEffort
    });
  }
}

add(
  'claude',
  'claude',
  'low medium high xhigh max',
  'high',
  'claude-opus-5-6 claude-opus-5-5 claude-sonnet-5-5 claude-haiku-5-5 claude-sonnet-5 claude-opus-5 claude-opus-4-8 claude-opus-4-7 opus sonnet haiku'
);
add('claude', 'claude', 'low medium high xhigh max', 'medium', 'claude-sonnet-5-6');
add('claude', 'fable', 'low medium high xhigh max', 'max', 'claude-fable-5-2 fable');
add('claude', 'fable', 'low medium high xhigh max', 'high', 'claude-fable-5-1 claude-fable-5');
add('claude', 'claude', '', null, 'claude-haiku-4-5-20251001');
add('claude', 'claude', 'low medium high max', 'high', 'claude-opus-4-6 claude-sonnet-4-6');
add('codex', 'codex', 'low medium high xhigh max ultra persistent', 'medium', 'gpt-6.3-astra');
add('codex', 'codex', 'low medium high xhigh max ultra', 'high', 'gpt-6.2-sol');
add('codex', 'codex', 'low medium high xhigh max ultra', 'low', 'gpt-6.2-astra gpt-6.1-terra gpt-6.1-sol');
add('codex', 'codex', 'low medium high xhigh max ultra', 'medium', 'gpt-6-astra gpt-6-sol');
add('codex', 'codex', 'low medium high xhigh max', 'medium', 'gpt-6-luna gpt-5.6-luna');
// Orca 1.4.312 worker-start rejects xhigh on Antigravity even though agent models lists it.
add('antigravity', 'gemini', 'low medium high', 'high', 'gemini-helium gemini-4-neon gemini-4-hydrogen');
add('antigravity', 'gemini', 'low medium high', 'high', 'gemini-4-carbon');
add(
  'antigravity',
  'gemini',
  '',
  null,
  'gemini-pro-orchestrator-neon gemini-pro-orchestrator gemini-pro-orchestrator-argon'
);
add('antigravity', '3p', 'low medium high', 'high', 'claude-opus-5-5 claude-sonnet-5-5');
add(
  'cursor',
  'cursor',
  '',
  null,
  'default composer-2.5 claude-opus-4-5 gemini-3.1-pro claude-haiku-4-5 gemini-3-flash gemini-3.5-flash claude-sonnet-4 gemini-2.5-flash kimi-k2.7-code'
);
add('cursor', 'cursor', 'minimal low medium high xhigh', 'high', 'gemini-helium');
add('cursor', 'cursor', 'low medium high xhigh', 'high', 'grok-4.7 grok-4.6 gemini-4-neon gemini-4-hydrogen');
add('cursor', 'cursor', 'low medium high xhigh max', 'medium', 'claude-opus-5-5 gpt-6.1-sol gpt-6-astra');
add(
  'cursor',
  'cursor',
  'low medium high xhigh max',
  'high',
  'claude-opus-5-6 claude-sonnet-5-6 claude-opus-5 claude-opus-4-8 gpt-6.2-sol claude-fable-5-2 gpt-6.2-astra claude-fable-5-1 claude-fable-5 claude-sonnet-5-5 claude-sonnet-5 claude-haiku-5-5'
);
add(
  'cursor',
  'cursor',
  'none low medium high xhigh max',
  'medium',
  'gpt-6-sol gpt-5.6-sol gpt-6.1-terra gpt-5.6-terra gpt-6-luna gpt-5.6-luna'
);
add('cursor', 'cursor', 'low medium high', 'medium', 'gemini-4-carbon gemini-4-argon gpt-5.1');
add('cursor', 'cursor', 'none low medium high xhigh', 'medium', 'gpt-5.5 gpt-5.4 gpt-5.4-mini gpt-5.4-nano');
add('cursor', 'cursor', 'low medium high xhigh max', 'max', 'gpt-6.3-astra');
add('cursor', 'cursor', 'low medium high', 'high', 'grok-4.5 gemini-3.8-flash');
add('cursor', 'cursor', 'minimal low medium high xhigh max', 'high', 'muse-spark-1.3 muse-wonder-1.0');
add('cursor', 'cursor', 'low medium high max', 'medium', 'claude-sonnet-4-6');
add('cursor', 'cursor', 'low medium high xhigh', 'medium', 'gpt-5.3-codex gpt-5.2');
add('cursor', 'cursor', 'low medium high xhigh max', 'xhigh', 'claude-opus-4-7');
add('cursor', 'cursor', 'low medium high max', 'high', 'claude-opus-4-6');
add('cursor', 'cursor', 'low high max', 'max', 'kimi-k3');
add('cursor', 'cursor', 'high max', 'high', 'glm-5.2');
add('cursor', 'cursor', 'low high max', 'high', 'glm-5p3 glm-5p3-flash');
add('cursor', 'cursor', 'none low medium high max', 'high', 'deepseek-v41-flash-1017');
add('cursor', 'cursor', 'minimal low medium high xhigh max', 'max', 'muse-ember-1.1');
models[DEEPSEEK_FREE] = Object.freeze({
  agent: 'opencode',
  model: DEEPSEEK_FREE,
  pool: 'opencode_free',
  efforts: Object.freeze([null]),
  defaultEffort: null
});

export const MODEL_POLICY = Object.freeze(models);

export function canonicalModel(id) {
  if (['claude/fable', 'claude/claude-fable-5-1', 'claude/claude-fable-5'].includes(id)) return FABLE;
  if (id === 'claude/opus') return OPUS;
  return id;
}

// Retired models stay in the catalog so historical records keep parsing. Automatic
// selection never uses them; only an explicit override that survives redirects can.
export const retired = (id) => canonicalModel(id) === FABLE || id === 'cursor/claude-fable-5-2';

export function tuple(id, effort = MODEL_POLICY[id].defaultEffort) {
  const { agent, model } = MODEL_POLICY[id];
  return { id, agent, model, effort };
}

export function resolveOverride(override, allowlist = MODEL_POLICY) {
  const text = typeof override === 'string';
  const match = text && /^([^/:]+\/[^/:]+)(?::([^/:]+))?$/.exec(override);
  if (text && !match) return null;
  const id = text ? match[1]
    : override?.agent === 'opencode' && override.model === DEEPSEEK_FREE ? DEEPSEEK_FREE
      : override?.agent + '/' + override?.model;
  const effort = text ? match[2] : override?.effort;
  if (!Object.hasOwn(MODEL_POLICY, id) || !Object.hasOwn(allowlist, id)) return null;
  const value = tuple(id, effort);
  return MODEL_POLICY[id].efforts.includes(value.effort) &&
    (allowlist[id].efforts ?? allowlist[id]).includes(value.effort)
    ? value
    : null;
}

// Resolve the entire redirect chain. A redirect replaces the source policy, but
// cannot bypass a pause or a cap at its final destination.
export function routeModel(choice, policy) {
  const seen = new Set();
  const original = choice;
  while (choice) {
    if (seen.has(choice.id)) return null;
    seen.add(choice.id);
    const rule = policy.modelRedirects?.[choice.id] ?? policy.modelRedirects?.[canonicalModel(choice.id)];
    if (!rule) return { ...choice, redirected: choice !== original };
    choice = resolveOverride(rule.target + (rule.effort ? ':' + rule.effort : ''));
  }
  return null;
}

export const paused = (id, policy) =>
  policy.pausedModels?.some((model) => canonicalModel(model) === canonicalModel(id));
export const modelCap = (id, policy) =>
  policy.modelConcurrencyCaps?.[id] ?? policy.modelConcurrencyCaps?.[canonicalModel(id)];
