import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const slugs = ['project', 'scope', 'team-id', 'project-id', 'mode'];
const options = Object.fromEntries([
  ...slugs.map((key) => [key, { type: 'string' }]),
  ...['prod', 'dry-run'].map((key) => [key, { type: 'boolean' }])
]);
const files = [
  ...['index.html', 'styles.css', 'app.js'].map((file) => ['src/feed/ui/' + file, file]),
  ...['vercel.json', 'package.json', 'favicon.svg', 'api/proxy.js'].map((file) => ['deploy/vercel-swarm/' + file, file])
];

async function main() {
  const { values } = parseArgs({ options });
  const { project, scope, mode = 'public' } = values;
  if (!project || !scope || !['public', 'private'].includes(mode) ||
      slugs.some((key) => values[key] !== undefined && !/^[a-z\d_][a-z\d_.-]*$/i.test(values[key]))) {
    throw new Error('Usage: node scripts/deploy-vercel-swarm.mjs --project NAME --scope SCOPE [--team-id ID] [--project-id ID] [--mode public|private] [--prod] [--dry-run]');
  }
  const base = await realpath(tmpdir());
  const checkout = await realpath(root);
  const fromCheckout = relative(checkout, base);
  if (!isAbsolute(fromCheckout) && !/^\.\.(?:[/\\]|$)/.test(fromCheckout)) {
    throw new Error('The temporary directory must be outside the repository.');
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('GIT_') && !['VERCEL_ORG_ID', 'VERCEL_PROJECT_ID'].includes(key)));
  const stage = await mkdtemp(join(base, 'orca-swarm-pulse-'));
  try {
    const git = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: stage, env, stdio: 'ignore' });
    if (git.status === 0) throw new Error('The staging directory must be outside every Git checkout.');
    await mkdir(join(stage, 'api'));
    for (const [source, target] of files) {
      const path = join(checkout, source);
      if (!(await lstat(path)).isFile() || await realpath(path) !== path) {
        throw new Error('Deployment assets must be regular files in the repository.');
      }
      await copyFile(path, join(stage, target));
    }
    if (values['dry-run']) {
      console.log(`Staged ${files.length} files for a ${mode} ${values.prod ? 'production' : 'preview'} deployment. Skipped Vercel checks and upload.`);
      return;
    }

    const run = (args) => {
      try {
        return execFileSync('vercel', [...args, '--scope', scope], { cwd: stage, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        if (err.code === 'ENOENT') throw new Error('Install the Vercel CLI and authenticate it before deploying.');
        throw new Error(`Vercel ${args[0]} ${args[1]?.startsWith('--') ? '' : args[1] ?? ''} failed. Check CLI access and project settings.`);
      }
    };
    const protection = JSON.parse(run(['project', 'protection', project, '--json']));
    if (!protection || typeof protection !== 'object' || Array.isArray(protection) ||
        !(typeof protection.projectId === 'string' || Object.hasOwn(protection, 'ssoProtection'))) {
      throw new Error('Could not read Vercel deployment protection.');
    }
    const all = protection.ssoProtection?.deploymentType === 'all';
    if (mode === 'private' && !all) throw new Error('Private mode requires Vercel Authentication for all deployments.');
    if (mode === 'public' && (all || protection.passwordProtection?.deploymentType === 'all' ||
      protection.trustedIps?.deploymentType === 'all')) {
      throw new Error('Public mode requires production custom domains to allow anonymous access.');
    }
    if (values['team-id'] || values['project-id']) {
      run(['link', '--project', project, '--yes']);
      const linked = JSON.parse(await readFile(join(stage, '.vercel', 'project.json'), 'utf8'));
      if ((values['team-id'] && values['team-id'] !== linked.orgId) ||
          (values['project-id'] && values['project-id'] !== linked.projectId)) {
        throw new Error('The Vercel scope or project does not match the supplied IDs.');
      }
    }
    const output = run(['deploy', '--project', protection.projectId ?? project, '--yes', ...(values.prod ? ['--prod'] : [])]);
    process.stdout.write(output);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof SyntaxError ? 'Could not parse the Vercel CLI response.' : err.message);
  process.exitCode = 1;
});
