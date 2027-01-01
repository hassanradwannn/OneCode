import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';

const [sourceRoot, previousApp, candidateApp, descriptorFile, previousSource] = process.argv.slice(2);
assert.equal(process.platform, 'darwin');
assert.match(previousSource, /^[a-f0-9]{40}$/u);
const requireSource = createRequire(path.join(sourceRoot, 'package.json'));
const contract = requireSource('./resources/updater/hotfix-contract.cjs');
const { extractFile } = requireSource('@electron/asar');
const loadJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const previousLock = JSON.parse(execFileSync('git', ['show', previousSource + ':package-lock.json'], { cwd: sourceRoot }));
const candidateLock = await loadJson(path.join(sourceRoot, 'package-lock.json'));
assert.deepEqual({ ...previousLock, version: candidateLock.version, packages: {
  ...previousLock.packages, '': { ...previousLock.packages[''], version: candidateLock.version }
} }, candidateLock, 'Dependency pins must match the older complete base');

const previousResources = await fs.realpath(path.join(previousApp, 'Contents', 'Resources'));
const candidateResources = await fs.realpath(path.join(candidateApp, 'Contents', 'Resources'));
const loadRuntime = async resources => contract.runtime(await loadJson(path.join(resources, 'updater', 'runtime.json')));
const published = contract.baseRelease(await loadJson(descriptorFile));
const previous = await loadRuntime(previousResources);
const candidate = await loadRuntime(candidateResources);
assert.equal(previous.id, published.runtime);
assert.equal(previous.baseVersion, published.version);
assert.equal(candidate.platform, 'darwin');
assert.equal(candidate.arch, process.arch);
assert.equal(candidate.platform, previous.platform);
assert.equal(candidate.arch, previous.arch);
assert.equal(candidate.electron, previous.electron);
assert.equal(candidate.channel ?? 'stable', previous.channel ?? 'stable');
assert.equal(candidate.loader, previous.loader, 'A different immutable bootstrap requires a new complete runtime');
const asar = path.join(candidateResources, 'app.asar');
assert.equal(JSON.parse(extractFile(asar, 'package.json')).version, candidate.baseVersion);
assert.equal(createHash('sha256').update(extractFile(asar, 'out/main/bootstrap.js')).digest('hex'), previous.loader);
await contract.verify(previousResources, previous.files);
await contract.verify(candidateResources, candidate.files);

const byPath = new Map(candidate.files.map(file => [file.path, file]));
assert.deepEqual([...byPath.keys()].sort(), previous.files.map(file => file.path).sort(), 'The native file sets differ');
const changed = previous.files.filter(file => byPath.get(file.path).sha256 !== file.sha256);
for (const file of changed) {
  const from = contract.location(previousResources, file.path);
  const to = contract.location(candidateResources, file.path);
  await fs.copyFile(from, to);
  await fs.chmod(to, (await fs.stat(from)).mode & 0o777);
}
console.log(`Reused ${changed.length} rebuilt native files from the verified ${previous.arch} base.`);
for (const file of changed) console.log(file.path);
const runtime = contract.runtime({ ...previous, baseVersion: candidate.baseVersion });
await fs.writeFile(path.join(candidateResources, 'updater', 'runtime.json'), JSON.stringify(runtime));
// Re-seal the outer app with its new application files. Embedded binaries keep their verified signatures.
execFileSync('codesign', ['--force', '--sign', '-', candidateApp], { stdio: 'inherit' });
execFileSync('codesign', ['--verify', '--deep', '--strict', candidateApp], { stdio: 'inherit' });
await contract.verify(candidateResources, runtime.files);
