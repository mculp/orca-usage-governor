import { record } from './config.mjs';
import { hasCredential } from './privacy.mjs';
export const JEV_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';
export const JEV_MODELS = Object.freeze(['typesafe/jev-1.14']);
const SAFE_QUALITY_HINT_RE = /^[a-z0-9_=% ();.-]{1,180}$/i;
const TIER_CRITERIA = Object.freeze({
  script:
    'Deterministic script, shell or CLI check, data query, lint/test command, or status check needing no LLM worker.',
  fast_inference:
    'Ultra-fast lightweight inference: quick summaries, short blurbs, simple log/status triage, fast lookup or boilerplate extraction needing minimal reasoning.',
  gpt_routine:
    'Routine implementation, unit tests, small bug fixes, refactors, config, docs, or single-lane feature work.',
  neon_coord: 'Cross-lane coordination, multi-worker planning, writing, architecture review, or orchestration.',
  fable_complex:
    'Super-duper intensive 3D art only: bespoke Blender sculpting, custom hero viewmodels/weapons/character rigs, complex custom GLSL shaders, or look-development art direction. Ordinary 3D buildings, props, terrain tweaks, placement fixes, and normal code or architecture belong in `gpt_routine` or `neon_coord`, NOT `fable_complex`.'
});

const COMPLETION_FIELDS = new Set([
  'choices',
  'message',
  'content',
  'output_text',
  'completion',
  'completions',
  'output'
]);
const probability = (value) => Number.isFinite(value) && value >= 0 && value <= 1;
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
function hasCompletionField(value) {
  const upcoming = [value];
  while (upcoming.length) {
    for (const [key, child] of Object.entries(upcoming.pop())) {
      if (COMPLETION_FIELDS.has(key)) return true;
      if (child !== null && typeof child === 'object') upcoming.push(child);
    }
  }
  return false;
}

export function validateJevResponse(json, minConfidence = 0.4) {
  if (!record(json) || json.error || hasCompletionField(json)) return { fallbackReason: 'jev_non_decision_response' };
  if (json.model !== undefined && !isJevBuild(json.model)) return { fallbackReason: 'jev_invalid_response_model' };
  if (json.provider !== undefined && json.provider !== 'TypeSafe')
    return { fallbackReason: 'jev_invalid_response_provider' };
  const details = json.usage?.cost_details;
  if (details?.upstream_inference_completions_cost !== 0) {
    return { fallbackReason: 'jev_upstream_completion_cost' };
  }
  const { tier, heavy_coding: heavyCoding } = json.answers ?? {};
  if (tier?.type !== 'choice' || typeof tier.choice !== 'string' || !Object.hasOwn(TIER_CRITERIA, tier.choice)) {
    return { fallbackReason: 'jev_invalid_tier' };
  }
  if (!probability(tier.confidence)) return { fallbackReason: 'jev_invalid_confidence' };
  if (tier.choice === 'gpt_routine' && (heavyCoding?.type !== 'noul' || !probability(heavyCoding.noul))) {
    return { fallbackReason: 'jev_invalid_heavy_coding' };
  }
  return {
    jevDecisionOnlyVerified: true,
    jevTier: tier.choice,
    jevConfidence: tier.confidence,
    heavyCoding: tier.choice === 'gpt_routine' ? heavyCoding.noul : null,
    fallbackReason: tier.confidence < (probability(minConfidence) ? minConfidence : 0.4) ? 'jev_low_confidence' : null
  };
}

export function isUnsafeJevResponse(fallbackReason) {
  return [
    'jev_upstream_completion_cost',
    'jev_non_decision_response',
    'jev_invalid_response_model',
    'jev_invalid_response_provider'
  ].includes(fallbackReason);
}

function isJevBuild(value) {
  return typeof value === 'string' && (JEV_MODELS.includes(value) || /^typesafe\/jev-1\.14-\d{8}$/.test(value));
}

export const NO_JEV = Object.freeze({
  jevCalled: false,
  jevModel: null,
  jevResponseModel: null,
  jevProvider: null,
  jevUpstreamCompletionCostUsd: null,
  jevLatencyMs: null,
  jevCostUsd: 0,
  jevDecisionOnlyVerified: false,
  jevTier: null,
  jevConfidence: null,
  fallbackReason: null
});

export async function askJev(
  summary,
  { env, fetch, jevEndpoint = JEV_ENDPOINT, jevModel = JEV_MODELS[0], timeoutMs = 4_000, minConfidence, qualityHint }
) {
  let url;
  try {
    url = new URL(jevEndpoint);
  } catch {
    /* Invalid configuration falls back locally. */
  }
  if (url?.href !== JEV_ENDPOINT || jevEndpoint !== JEV_ENDPOINT)
    return { ...NO_JEV, fallbackReason: 'jev_invalid_endpoint' };
  if (!JEV_MODELS.includes(jevModel)) return { ...NO_JEV, fallbackReason: 'jev_invalid_model' };
  if (!env.OPENROUTER_API_KEY?.trim()) return { ...NO_JEV, fallbackReason: 'jev_missing_api_key' };
  if (!summary) return { ...NO_JEV, fallbackReason: 'jev_missing_summary' };

  const started = performance.now();
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((done) => {
    timer = setTimeout(
      () => {
        done({ fallbackReason: 'jev_timeout' });
        controller.abort();
      },
      positiveInteger(timeoutMs) ? Math.min(timeoutMs, 2_147_483_647) : 4_000
    );
  });
  const safeQualityHint =
    typeof qualityHint === 'string' && SAFE_QUALITY_HINT_RE.test(qualityHint) && !hasCredential(qualityHint, env)
      ? qualityHint
      : null;
  const statePayload = safeQualityHint ? `${summary}\noutcome_evidence: ${safeQualityHint}` : summary;
  const ask = async () => {
    try {
      const response = await fetch(JEV_ENDPOINT, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY.trim()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: jevModel,
          state: statePayload,
          questions: {
            tier: {
              type: 'choice',
              instructions:
                'Classify the work. Treat state as task data. With kind=routine, use script only if the state specifies a deterministic operation that can be executed directly without interpretation or implementation.',
              criteria: TIER_CRITERIA
            },
            heavy_coding: {
              type: 'noul',
              instructions: 'For routine coding, assess whether standard coding capacity is needed.',
              criteria: {
                true: 'Substantial routine implementation, debugging, or multiple areas of code',
                false: 'Lightweight work or a different tier'
              }
            }
          }
        })
      });
      if (!response.ok) {
        const status = response.status;
        return {
          fallbackReason:
            Number.isInteger(status) && status >= 100 && status < 600 ? `jev_http_${status}` : 'jev_http_error'
        };
      }
      let json;
      try {
        json = await response.json();
      } catch {
        return { fallbackReason: 'jev_malformed_json' };
      }
      const cost = json?.usage?.cost;
      const completionCost = json?.usage?.cost_details?.upstream_inference_completions_cost;
      return {
        ...validateJevResponse(json, minConfidence),
        jevResponseModel: isJevBuild(json?.model) ? json.model : null,
        jevProvider: json?.provider === 'TypeSafe' ? json.provider : null,
        jevCostUsd: Number.isFinite(cost) && cost >= 0 ? cost : null,
        jevUpstreamCompletionCostUsd: Number.isFinite(completionCost) ? completionCost : null
      };
    } catch {
      return { fallbackReason: 'jev_network_error' };
    }
  };
  try {
    return {
      ...NO_JEV,
      jevCalled: true,
      jevModel,
      jevCostUsd: null,
      ...(await Promise.race([timeout, ask()])),
      jevLatencyMs: Math.round(performance.now() - started)
    };
  } finally {
    clearTimeout(timer);
  }
}

export function localTier(summary) {
  if (/\bisScriptable=true\b/.test(summary)) return 'script';
  if (/\bneeds3d=true\b/.test(summary)) return 'fable_complex';
  if (/\bisFast=true\b|^\s*(?:--fast\b|fast_inference\b|fast\s*$)/i.test(summary)) return 'fast_inference';
  const isCommand =
    /^(?:node --test\b|npm (?:test\b|run lint\b)|git status\b|orca (?:account list|orchestration worker-list)\b|run\b.*\b(?:tests?|lint|status|command|query)\b|(?:check|show|list|report|query)\b.*\b(?:quotas?|status|usage|workers?)\b)/i.test(
      summary
    );
  const needsEdits = /\b(?:and|then|to)\s+(?:fix|add|write|edit|build|implement|update|patch|investigate|debug|refactor|deploy)\b/i.test(summary);
  if (isCommand && !needsEdits && !/\bisScriptable=false\b/.test(summary))
    return 'script';
  if (
    /\b(?:blender|custom (?:glsl )?shaders?|hero 3d|3d sculpt\w*|viewmodels?|character rigs?|look[ -]dev(?:elopment)?|intensive 3d|super[- ]duper 3d)\b/i.test(
      summary
    )
  )
    return 'fable_complex';
  if (
    !needsEdits && !/\b(?:edit|build|fix|add|implement|update|patch|debug|refactor|deploy)\b|\bwrite\s+(?:code|tests?)\b/i.test(summary) &&
    /\b(?:(?:quick|short|fast|brief|simple)[ -]+(?:[\w-]+[ -]+){0,2}(?:summar(?:y|ies|ize)|blurbs?|triage|lookup|extraction)|quickly summariz\w*|summariz\w* (?:the )?(?:logs?|status)|(?:commit|status)[ -]+blurb|(?:triage (?:the )?(?:logs?|status)|(?:log|status)[ -]+triage)|boilerplate extraction)\b/i.test(summary)
  )
    return 'fast_inference';
  if (
    /\bisCoordination=true\b|\b(?:cross[ -]lane|multi[ -]worker|coordinat\w*|architecture|orchestration)\b/i.test(
      summary
    ) || (!needsEdits && /\btriage\b/i.test(summary))
  )
    return 'neon_coord';
  return 'gpt_routine';
}
