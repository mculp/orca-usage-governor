import { canonicalModel, modelCap, MODEL_POLICY, paused, routeModel, tuple } from './catalog.mjs';

const executables = { claude: 'claude', codex: 'codex', agy: 'antigravity', 'cursor-agent': 'cursor' };
const pass = { action: 'pass' };

// Accept only literal words. Retain the original byte ranges so rewriting one
// option never re-quotes the rest of a launch or changes permission flags.
function parseCommand(command) {
  if (typeof command !== 'string' || command.length > 8192 || /[\r\n\0]/.test(command)) return;
  const words = [];
  const token = /[ \t]+|(?:--(?:model|effort)=)?'[^']*'|[a-zA-Z0-9_.:/=@,+-]+/y;
  while (token.lastIndex < command.length) {
    const index = token.lastIndex;
    const match = token.exec(command);
    if (!match) return;
    const raw = match[0];
    if (/^[ \t]/.test(raw)) continue;
    if (index && !/[ \t]/.test(command[index - 1])) return;
    const quote = raw.startsWith("'") ? 1 : 0;
    const end = token.lastIndex - quote;
    words.push({ start: index + quote, end, text: command.slice(index + quote, end) });
  }
  const executable = words.shift()?.text.split('/').pop();
  if (!Object.hasOwn(executables, executable)) return;
  const agent = executables[executable];
  let model, effort;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word.text === '--' || !word.text.startsWith('-')) return;
    const [flag] = word.text.split('=');
    if (flag === '--model' || flag === '-m' || flag === '--effort') {
      const value =
        flag === word.text
          ? words[++i]
          : { start: word.start + flag.length + 1, end: word.end, text: word.text.slice(flag.length + 1) };
      if (value && flag !== word.text && value.text.startsWith("'") && value.text.endsWith("'")) {
        value.start++;
        value.end--;
        value.text = value.text.slice(1, -1);
      }
      if (!value || !/^[\w.][\w.-]*$/.test(value.text)) return;
      if (flag === '--effort') {
        if (effort) return;
        effort = value;
      } else {
        if (model) return;
        model = value;
      }
    } else if (['-c', '--config'].includes(flag)) {
      if (agent !== 'codex' || flag !== word.text || effort) return;
      const arg = words[++i];
      const value = /^model_reasoning_effort="([\w-]+)"$/.exec(arg?.text);
      if (!value) return;
      effort = { start: arg.end - value[1].length - 1, end: arg.end - 1, text: value[1] };
    } else if (
      [
        '--permission-mode',
        '--sandbox',
        '--ask' + '-for-approval',
        '--add-dir',
        '--cwd',
        '--profile',
        '--session-id'
      ].includes(flag)
    ) {
      if (flag === word.text && (!words[++i] || words[i].text.startsWith('-'))) return;
    } else if (
      ![
        '--dangerously-skip-permissions',
        '--dangerously-bypass-approvals-and-sandbox',
        '--allow-dangerously-skip-permissions',
        '--full-auto',
        '--yolo',
        '--force',
        '--trust',
        '--no-alt-screen',
        '--verbose',
        '--enable-auto-mode',
        '--disable-slash-commands',
        '--continue'
      ].includes(flag)
    )
      return;
  }
  return { agent, model, effort };
}

function rewrite(command, parsed, target, explicitEffort) {
  const { model, effort, agent } = parsed;
  if (target.agent !== agent) return null;
  const edits = [[model, target.model]];
  if (effort) {
    if (target.effort === null) return null;
    if (explicitEffort || !MODEL_POLICY[target.id].efforts.includes(effort.text)) edits.push([effort, target.effort]);
  } else if (explicitEffort) {
    if (agent === 'codex') command += ' -c \'model_reasoning_effort="' + target.effort + '"\'';
    else if (agent === 'claude') command += " --effort '" + target.effort + "'";
    else return null;
  }
  for (const [range, value] of edits.sort(([a], [b]) => b.start - a.start)) {
    command = command.slice(0, range.start) + value + command.slice(range.end);
  }
  return command;
}

export function evaluateLaunchHook({ event, snapshot = {}, policy = {}, workspaceHost }) {
  if (policy.hookMode === 'off' || !event || workspaceHost === undefined) return pass;
  const host = typeof workspaceHost === 'object' ? workspaceHost?.hostId : workspaceHost;
  const path = workspaceHost?.path ?? event.workspacePath ?? event.workspaceId ?? '';
  if ((host != null && host !== 'local') || /(?:^|::)[\\/]{2}wsl(?:\$|\.localhost)[\\/]/i.test(path)) return pass;
  const parsed = parseCommand(event.command);
  if (!parsed || (event.agent && parsed.agent !== event.agent && executables[event.agent] !== parsed.agent))
    return pass;
  const source = parsed.agent + '/' + parsed.model?.text;
  const known = Object.hasOwn(MODEL_POLICY, source);
  const target = known && routeModel(tuple(source), policy);
  const local = snapshot.hosts?.local ?? {};
  const hostCap = local.maxConcurrent ?? policy.hosts?.local?.maxConcurrent;
  const cap = target && modelCap(target.id, policy);
  let action = 'pass';
  let reason = 'no_change';
  let command;
  if (local.healthReason) {
    action = 'deny';
    reason = local.healthReason;
  } else if (hostCap != null && local.active >= hostCap) {
    action = 'deny';
    reason = 'local_host_concurrency_cap';
  } else if (target && paused(target.id, policy)) {
    action = 'deny';
    reason = 'model_paused';
  } else if (target && cap != null && (snapshot.modelCounts?.[canonicalModel(target.id)] ?? 0) >= cap) {
    action = 'deny';
    reason = 'model_concurrency_cap';
  } else if (target?.redirected) {
    const rule = policy.modelRedirects[source] ?? policy.modelRedirects[canonicalModel(source)];
    command = rewrite(event.command, parsed, target, rule.effort);
    if (command === null) return pass;
    action = 'rewrite';
    reason = 'model_redirected';
  }
  const requested = {
    agent: parsed.agent,
    model: parsed.model?.text ?? null,
    id: known ? source : null,
    effort: parsed.effort?.text ?? null
  };
  const rule = policy.modelRedirects?.[source] ?? policy.modelRedirects?.[canonicalModel(source)];
  const decision = {
    action, reason, host: 'local', selected: action === 'pass' ? requested : target || null,
    source: known ? source : null,
    ...(action === 'rewrite' ? {
      downgradeReason: 'model_redirected',
      redirectFrom: source,
      redirectReason: rule?.reason ?? (paused(source, policy) ? 'the preferred model is paused' : null),
      redirectSourcePaused: paused(source, policy)
    } : {})
  };
  if (policy.hookMode !== 'enforce') return {
    action: 'pass', shadowDecision: decision,
    launchDecision: { action: 'pass', reason: 'shadow_mode', host: 'local', selected: requested }
  };
  if (action === 'rewrite') return { action, command, decision };
  if (action === 'deny') return { action, reason, decision };
  return { action, decision };
}
