import { createHash } from 'node:crypto';
import { record, safeHost } from './config.mjs';

export function hostRef(host) {
  if (!safeHost(host)) return null;
  if (host === 'local') return host;
  return 'remote-' + createHash('sha256').update(host).digest('hex');
}

const isCredentialVariable = (name) =>
  /(?:^|_)(?:API_?KEY|ACCESS_KEY|PRIVATE_KEY|TOKEN|PASSWORD|SECRET|CREDENTIALS?|PAIRING_CODE|REMOTE_PAIRING)(?:_|$)/i.test(
    name
  );

export function localCredentials(env) {
  return Object.entries(env)
    .filter(
      ([name, value]) =>
        isCredentialVariable(name) &&
        typeof value === 'string' &&
        (value.length >= 8 || (name === 'OPENROUTER_API_KEY' && value.trim()))
    )
    .flatMap(([, value]) => (value === value.trim() ? [value] : [value, value.trim()].filter(Boolean)));
}

export function withoutCredentials(env) {
  const credentials = localCredentials(env);
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name, value]) =>
        !isCredentialVariable(name) &&
        !(typeof value === 'string' && credentials.some((credential) => value.includes(credential)))
    )
  );
}

export function redactSecrets(value, key = process.env.OPENROUTER_API_KEY, { redactOpaque = true } = {}) {
  if (key) value = value.replaceAll(key, '[redacted]');
  const redacted = value
    .replace(/(?<![-\w])[A-Z_][A-Z0-9_]*\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '[redacted]')
    .replace(/\b(?:authorization\s*:\s*)?bearer\s+[^\s,;"']+/gi, '[redacted]')
    .replace(
      /\b(?:api[-_ ]?key|(?:access|auth|session|refresh)[-_ ]?token|token|secret|password|credentials?)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
      '[redacted]'
    )
    .replace(/([a-z][a-z\d+.-]*:\/\/)[^\s/@]+@/gi, '$1')
    .replace(/\b(?:https?|ssh|ftp):\/\/[^\s<>"']*[?#][^\s<>"']*/gi, '[redacted]')
    .replace(/-----BEGIN [^-\r\n]+-----[\s\S]*?(?:-----END [^-\r\n]+-----|$)/gi, '[redacted]')
    .replace(
      /\b(?:sk|or[-]|ghp|gho|ghu|ghs|ghr|github_pat|xo[x][a-z]|hf|lin[_]api|AI[z]a|AKIA|ASIA)[-_]?[a-z0-9_-]{12,}\b/gi,
      '[redacted]'
    )
    .replace(/\beyJ[a-z\d_-]+\.[a-z\d_-]+(?:\.[a-z\d_-]+)?\b/gi, '[redacted]');
  return redactOpaque ? redacted.replace(/\b[a-z\d_+/=-]{32,}\b/gi, '[redacted]') : redacted;
}

function cleanText(value) {
  if (typeof value !== 'string') return '';
  const text = value
    .normalize('NFKC')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\p{Cc}\p{Cf}]/gu, (character) => (/[\n\r\t]/.test(character) ? character : ''))
    .replace(
      /(?:```|~~~|<\/?(?:system|developer|assistant|user|context|instructions|conversation|transcript)\b[^>]*>|<\|[^>]*\|>|\[\/?(?:INST|SYSTEM|DEVELOPER|ASSISTANT|USER)\]|<<\/?SYS>>|(?:===|---|###)\s*(?:TASK|INSTRUCTIONS|JSON|SYSTEM|BEGIN|END|CONVERSATION|AGENT|DISPATCH|CLI COMMANDS)[^\r\n]*)[\s\S]*$/i,
      ''
    )
    .replace(
      /(?:^|\s)(?:(?:system(?: prompt)?|developer(?: message)?|assistant|user|agent (?:instructions|context|preamble|role)|conversation(?: history)?|transcript|preamble|stack trace)\s*:|ignore (?:all |any |the )?(?:previous|prior|above) instructions|you are\b|your (?:task|orca session|coordinator|instructions) (?:id |is|are)|placement:)[\s\S]*$/i,
      ''
    )
    .replace(
      /(?:^|[\r\n])\s*(?:(?:[\w.]*Error|Exception|Traceback)[\s:(]|at\s+\S+[^\r\n]*:\d+|File\s+"[^"\r\n]+",\s+line\s+\d+)[\s\S]*$/i,
      ''
    );
  return redactSecrets(text)
    .replace(/(['"`])(?:[a-z]:[\\/]|\\\\|~\/|\/)[^\r\n]*?\1/gi, '')
    .replace(/(^|[\s'"`(=,:])(?:[a-z]:[\\/]|\\\\|~\/|\/)[^\s'"`()<>]+/gi, '$1')
    .replaceAll('[redacted]', '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Short plain-text labels and notes: secrets, URLs with credentials and filesystem paths are removed.
export function sanitizeShortText(value, maxChars = 120, env = process.env) {
  const credentials = localCredentials(env);
  const text = cleanText(credentials.reduce((v, key) => v.replaceAll(key, ''), typeof value === 'string' ? value : ''));
  if (hasCredential(text, env)) return '';
  return text.slice(0, maxChars).trim().replace(/[\uD800-\uDBFF]$/, '');
}

export function sanitizeTaskSummary(input, maxChars = 480) {
  if (!record(input)) return '';
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.min(480, Math.floor(maxChars))) : 480;
  const values = [cleanText(input.summary) || cleanText(input.title)];
  const kind = cleanText(input.kind);
  const areas = Array.isArray(input.areas) ? input.areas.slice(0, 8).map(cleanText).filter(Boolean) : [];
  if (kind) values.push(`kind=${kind}`);
  if (Number.isSafeInteger(input.fileCount) && input.fileCount >= 0) values.push(`files=${input.fileCount}`);
  if (areas.length) values.push(`areas=${areas.join(', ')}`);
  for (const field of ['needs3d', 'needsBrowser', 'isCoordination', 'isScriptable', 'isFast']) {
    if (typeof input[field] === 'boolean') values.push(`${field}=${input[field]}`);
  }
  return values
    .filter(Boolean)
    .join(' | ')
    .slice(0, limit)
    .trim()
    .replace(/[\uD800-\uDBFF]$/, '');
}

export function hasCredential(value, env) {
  if (typeof value !== 'string') return false;
  return (
    localCredentials(env).some((secret) => value.includes(secret)) ||
    /(?:^|[^\w])(?:[A-Z0-9]+_)*(?:API_?KEY|ACCESS_KEY|PRIVATE_KEY|TOKEN|PASSWORD|SECRET|CREDENTIALS?|PAIRING_CODE|REMOTE_PAIRING)(?:_\w+)?["']?\s*[:=]\s*\S+/i.test(
      value
    ) ||
    /[?&](?:key|code|auth|signature|access_token)=[^&\s]+/i.test(value) ||
    /\b(?:bearer\s+\S+|(?:api[-_ ]?key|(?:access|auth|session|refresh)[-_ ]?token|token|secret|password|credentials?|pairing_code)["']?\s*[:=]\s*\S+|(?:sk[-]|or[-]|gh[pousr]_|github[_]pat_|xo[x][a-z]-|lin[_]api_|AI[z]a|AKIA|ASIA|hf_)[\w-]+|eyJ[\w-]+\.[\w-]+)|-----BEGIN [^-]*PRIVATE KEY|[a-z]+:\/\/[^\s/@]+@/i.test(
      value
    )
  );
}
