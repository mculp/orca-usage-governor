import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdirSync, readFileSync, unlinkSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { writePrivate } from './config.mjs';
import { provenancePaths, startProvenanceTracking } from '../provenance.js';

const hookNames = ['post-commit', 'post-rewrite'];
const marker = '# Managed by Orca Usage Governor';
const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const entry = fileURLToPath(new URL('../../bin/orca-governor-git-hook.mjs', import.meta.url));
const text = {
  install: 'Installed the Usage Governor git hooks.',
  uninstall: 'Uninstalled the Usage Governor git hooks.',
  status: 'Usage Governor git hooks are'
};

function gitConfig(env, args, missing = []) {
  const result = spawnSync('git', ['config', '--global', ...args], { env, encoding: 'utf8', timeout: 2000 });
  if (missing.includes(result.status)) return '';
  if (result.status !== 0) throw new Error('Git global configuration is unavailable');
  return result.stdout;
}

function existingHooks(env) {
  return gitConfig(env, ['--null', '--get-all', 'core.hooksPath'], [1]).split('\0').filter(Boolean);
}

function managed(path) {
  try {
    return readFileSync(path, 'utf8').startsWith('#!/bin/sh\n' + marker + '\n');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return managed(path);
  } catch {
    return false;
  }
}

function previousPaths(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

export function runGitHooks(argv, options = {}) {
  const { env = process.env } = options;
  const [action, ...args] = argv;
  if (!Object.hasOwn(text, action)) throw new Error('Expected hooks install, status or uninstall');
  const { values } = parseArgs({
    args,
    options: { json: { type: 'boolean' }, ...(action === 'install' ? { force: { type: 'boolean' } } : {}) }
  });
  const paths = provenancePaths(options);
  const hooks = hookNames.map((name) => join(paths.hooks, name));
  const receipt = join(paths.hooks, 'previous-hooks-path.json');
  const configured = existingHooks(env);
  const active = configured.at(-1) === paths.hooks;
  if (action === 'install') {
    if (!active && configured.length && !values.force) {
      const error = 'A different global core.hooksPath is configured. Use hooks install --force to replace it.';
      return { exitCode: 1, ...(values.json ? { result: { installed: false, error } } : { line: error }) };
    }
    mkdirSync(paths.hooks, { recursive: true, mode: 0o700 });
    const ephemeralGuard = [
      'if [ "${ORCA_GOVERNOR_DISABLE_HOOKS:-}" = "1" ]; then exit 0; fi',
      '_og_p="$(pwd -P 2>/dev/null || printf \'%s\' "${PWD:-}")"',
      'case "$_og_p/" in',
      '  /tmp/*|/private/tmp/*|/var/folders/*|/private/var/folders/*|*/.giraffe/runs/*|*/tmp/*|*/.tmp/*|*/.pytest_cache/*|*/node_modules/*) exit 0 ;;',
      'esac',
      'if [ -n "${TMPDIR:-}" ]; then',
      '  _og_t="${TMPDIR%/}"',
      '  if [ -n "$_og_t" ]; then',
      '    case "$_og_p/" in',
      '      "$_og_t"/*) exit 0 ;;',
      '    esac',
      '  fi',
      'fi'
    ].join('\n') + '\n';
    for (const hook of hooks) {
      const args = [process.execPath, entry, hook.slice(paths.hooks.length + 1)];
      writePrivate(hook, '#!/bin/sh\n' + marker + '\n' + ephemeralGuard +
        'ORCA_GOVERNOR_STATE_DIR=' +
        shellQuote(dirname(paths.meta)) + '\nexport ORCA_GOVERNOR_STATE_DIR\nexec ' +
        args.map(shellQuote).join(' ') + ' "$@"\n');
      chmodSync(hook, 0o700);
    }
    if (!active) {
      writePrivate(receipt, JSON.stringify(configured) + '\n');
      gitConfig(env, ['--replace-all', 'core.hooksPath', paths.hooks]);
    }
    startProvenanceTracking(options);
  } else if (action === 'uninstall') {
    if (active) {
      const previous = previousPaths(receipt);
      gitConfig(env, ['--fixed-value', '--unset-all', 'core.hooksPath', paths.hooks]);
      for (const old of previous) gitConfig(env, ['--add', 'core.hooksPath', old]);
    }
    for (const hook of hooks) {
      if (managed(hook)) unlinkSync(hook);
    }
    if (active) {
      try {
        unlinkSync(receipt);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  const result = {
    installed: existingHooks(env).at(-1) === paths.hooks && hooks.every(executable),
    hooksPath: paths.hooks
  };
  const line = action === 'status' ? text.status + (result.installed ? ' installed.' : ' inactive.') : text[action];
  return { exitCode: 0, ...(values.json ? { result } : { line }) };
}
