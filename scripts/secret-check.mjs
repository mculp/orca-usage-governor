import { execFileSync } from 'node:child_process';
import { readFileSync, lstatSync, readlinkSync } from 'node:fs';

function readBlocklist(file) {
  if (!file) return [];
  try {
    return readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line && !line.startsWith('#'));
  } catch {
    console.error('Cannot read SECRET_CHECK_BLOCKLIST_FILE. Publication check stopped.');
    process.exit(1);
  }
}

const blocklist = readBlocklist(process.env.SECRET_CHECK_BLOCKLIST_FILE);
// Split key prefixes so the scanner can inspect its own source.
const keys = ['sk' + '-', 'xo' + 'xb-', 'xo' + 'xp-', 'gh' + 'p_', 'github' + '_pat_', 'lin' + '_api_', 'AI' + 'za'];
const lan = /\b(?:192\.168|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/;
const personalPath = /(?:^|[\s"'=])(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[A-Za-z0-9._-]+/;
const lanHost = /\b[a-z0-9-]+\.lan\b/i;
const uuid =
  /(?<![a-f\d])(?!00000000-0000-4000-8000-\d{12}(?![a-f\d]))[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}(?![a-f\d])/i;

function issueFor(text) {
  if (keys.some((key) => text.includes(key)) || /\b(?:or[-]|xo[x])[\w-]{12,}/.test(text)) return 'credential prefix';
  if (lan.test(text)) return 'private address';
  if (personalPath.test(text.replaceAll('\\\\', '\\'))) return 'personal path';
  if (lanHost.test(text)) return 'private hostname';
  if (uuid.test(text)) return 'non-fixture UUID';
  const lower = text.toLowerCase();
  if (blocklist.some((entry) => lower.includes(entry))) return 'local blocklist match';
}

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
let failed = 0;
for (const file of files) {
  const staged = execFileSync('git', ['show', ':' + file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const info = lstatSync(file, { throwIfNoEntry: false });
  const body = !info ? '' : info.isSymbolicLink() ? readlinkSync(file) : readFileSync(file, 'utf8');
  const nameIssue = issueFor(file);
  const issue = nameIssue || issueFor(body) || issueFor(staged);
  if (issue) {
    failed++;
    console.error((nameIssue ? '[filename withheld]' : file) + ' failed the publication check (' + issue + ')');
  }
}
if (failed) process.exitCode = 1;
else console.log('Checked ' + files.length + ' tracked files. No private identifiers or credentials found.');
