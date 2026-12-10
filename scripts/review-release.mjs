// Read-only maintainer preflight. Does not stage, commit, tag, build, upload,
// change permissions or publish. A successful review is not release approval.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const json = name => JSON.parse(read(name));
function git(args) {
  const result = spawnSync('git', ['--no-optional-locks', ...args], {
    cwd: root, encoding: 'utf8', shell: false, windowsHide: true,
    timeout: 15000, maxBuffer: 4 * 1024 * 1024
  });
  if (result.error || result.status !== 0)
    throw new Error('Git review failed: ' + (result.error?.message ?? result.stderr.trim() ?? result.status));
  return result.stdout.trimEnd();
}

const pkg = json('package.json'), lock = json('package-lock.json'), manifest = json('extension/manifest.json');
const version = pkg.version;
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid stable version.');
const sourceVersion = /export const APP_VERSION = '([^']+)'/.exec(read('src/main/version.ts'))?.[1];
const metadata = {
  package: version,
  lock: lock.version,
  lockRoot: lock.packages?.['']?.version,
  app: sourceVersion,
  companion: manifest.version,
  companionName: manifest.version_name,
  windows: pkg.shortVersionWindows
};
const versionMatches = Object.entries(metadata).every(([key, value]) => value === (key === 'windows' ? version + '.0' : version));
const notes = 'docs/release-notes/v' + version + '.md';
const notesPresent = fs.existsSync(path.join(root, notes));
const revision = git(['rev-parse', 'HEAD']);
const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
const changes = git(['status', '--short', '--untracked-files=all']);
const localTag = git(['tag', '--list', 'v' + version]);
let whitespaceClean = true;
try {
  git(['diff', '--check', '--no-ext-diff', '--no-textconv']);
  git(['diff', '--cached', '--check', '--no-ext-diff', '--no-textconv']);
} catch { whitespaceClean = false; }
const review = {
  version, revision, branch, metadata, versionMatches, notes, notesPresent,
  whitespaceClean, localTagExists: Boolean(localTag),
  worktreeClean: !changes, changes: changes.split(/\r?\n/).filter(Boolean),
  releaseReady: false,
  outstanding: ['Review exact intended source changes', 'Confirm tests and production verification for exact revision',
    'Confirm immutable remote tag and matching source revision', 'Verify both platform builds and complete checksum register',
    'Confirm explicit publication decision']
};
console.log(JSON.stringify(review, null, 2));
if (!versionMatches || !notesPresent || !whitespaceClean) process.exitCode = 1;
