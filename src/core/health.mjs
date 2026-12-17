import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';

// The probe functions are serialized into the paired-host probe. They take
// their modules as arguments and cannot hold comments or refer to module scope.
export function probeHealth(fs, childProcess, platform, path) {
  const health = { platform, freeDiskGib: null, swapUsedPct: null, swapUsedGib: null, memoryFreePct: null };
  try {
    const disk = fs.statfsSync(path);
    health.freeDiskGib = Math.floor((disk.bavail * disk.bsize * 10) / 1024 ** 3) / 10;
  } catch {}
  if (platform === 'darwin') {
    try {
      const text = childProcess.execFileSync('/usr/bin/memory_pressure', ['-Q'], {
        encoding: 'utf8',
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const match = /^System-wide memory free percentage: *(\d+(?:\.\d+)?)%/m.exec(text);
      if (match && Number(match[1]) <= 100) health.memoryFreePct = Number(match[1]);
    } catch {}
  }
  try {
    let total;
    let used;
    if (platform === 'darwin') {
      const text = childProcess.execFileSync('/usr/sbin/sysctl', ['-n', 'vm.swapusage'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const size = (name) => {
        const match = new RegExp('\\b' + name + '\\s*=\\s*(\\d+(?:\\.\\d+)?)([KMGT])').exec(text);
        return match ? Number(match[1]) * 1024 ** 'KMGT'.indexOf(match[2]) : NaN;
      };
      total = size('total');
      used = size('used');
      if (Number.isFinite(used)) health.swapUsedGib = used / 1024 ** 2;
    } else if (platform === 'linux') {
      const text = fs.readFileSync('/proc/meminfo', 'utf8');
      const size = (name) => Number((new RegExp(name + ': *([0-9]+)').exec(text) || [])[1]);
      total = size('SwapTotal');
      used = total - size('SwapFree');
    }
    if (Number.isFinite(total) && Number.isFinite(used) && total >= 0 && used >= 0)
      health.swapUsedPct = total ? Math.round((used / total) * 1000) / 10 : 0;
  } catch {}
  return health;
}

// How Codex is signed in: 'chatgpt' (subscription), 'apikey' (metered) or null.
// The status text can contain a masked key, so only the classification leaves.
export function probeCodexAuth(childProcess, account, env) {
  if (account?.activeAccountId || account?.activeAccountIdsByRuntime?.host) return 'chatgpt';
  const kind = String(account?.systemDefault?.authKind ?? '');
  if (/api/i.test(kind)) return 'apikey';
  if (/oauth|chatgpt/i.test(kind)) return 'chatgpt';
  try {
    const run = childProcess.spawnSync('codex', ['login', 'status'], { env, encoding: 'utf8', timeout: 2500 });
    const text = String(run.stdout) + ' ' + String(run.stderr);
    if (/api[ _-]?key|auth_mode[^a-z]*apikey/i.test(text)) return 'apikey';
    if (run.status === 0 && /chatgpt/i.test(text)) return 'chatgpt';
  } catch {}
  return null;
}

export function probeMemory(os) {
  return {
    freeMemoryGib: Math.round((os.freemem() / 1024 ** 3) * 10) / 10,
    totalMemoryGib: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10
  };
}

export const readLocalHealth = () => ({
  ...probeHealth(fs, childProcess, process.platform, os.homedir()),
  ...probeMemory(os)
});

export function hostLimits({ hosts, policy }, name) {
  const host = hosts[name];
  return {
    minFreeDiskGib: host?.minFreeDiskGib ?? policy.minFreeDiskGib,
    warnFreeDiskGib: host?.warnFreeDiskGib ?? policy.warnFreeDiskGib,
    maxSwapUsedPct: host?.maxSwapUsedPct ?? policy.maxSwapUsedPct,
    minMemoryFreePct: host?.minMemoryFreePct ?? policy.minMemoryFreePct,
    maxSwapUsedGib: host?.maxSwapUsedGib === undefined ? policy.maxSwapUsedGib : host.maxSwapUsedGib,
    maxConcurrentBrowser: host?.maxConcurrentBrowser ?? policy.maxConcurrentBrowser
  };
}

// An unreadable measurement never blocks: the guard acts only on what it knows.
export function healthReason(health, limits) {
  if (Number.isFinite(health?.freeDiskGib) && health.freeDiskGib < limits.minFreeDiskGib) return 'host_low_disk';
  if (health?.platform === 'darwin') {
    if (Number.isFinite(health.memoryFreePct) && health.memoryFreePct < limits.minMemoryFreePct)
      return 'host_low_memory';
    if (
      Number.isFinite(health.swapUsedGib) &&
      Number.isFinite(limits.maxSwapUsedGib) &&
      health.swapUsedGib > limits.maxSwapUsedGib
    )
      return 'host_high_swap';
  } else if (Number.isFinite(health?.swapUsedPct) && health.swapUsedPct > limits.maxSwapUsedPct) {
    return 'host_high_swap';
  }
  return null;
}

// A soft warning that stops short of the hard block: optional offload avoids the host.
export function healthWarning(health, limits) {
  return !healthReason(health, limits) && Number.isFinite(health?.freeDiskGib) && health.freeDiskGib < limits.warnFreeDiskGib
    ? 'host_low_disk'
    : null;
}
