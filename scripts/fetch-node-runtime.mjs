/** Private plugin runtime, from one pinned official Node archive; never a system install. */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { NODE_RUNTIME } from './packaging-versions.mjs';
import { normalizeArch, normalizePlatform, parseTarget } from './packaging-targets.mjs';
import { fetchWithRetry } from './fetch-retry.mjs';

const repository = path.resolve(import.meta.dirname, '..');
const archiveTarget = { win32: ['win', 'zip'], linux: ['linux', 'tar.xz'], darwin: ['darwin', 'tar.gz'] };
export function nodeRuntimeAsset(arch, platform = 'win32') {
  arch = normalizeArch(arch);
  platform = normalizePlatform(platform);
  const [os, extension] = archiveTarget[platform];
  const archiveRoot = `node-${NODE_RUNTIME.version}-${os}-${arch}`;
  const file = `${archiveRoot}.${extension}`;
  return { file, archiveRoot, platform, arch, version: NODE_RUNTIME.version, sha256: NODE_RUNTIME.targets[platform][arch].sha256,
    url: `https://nodejs.org/dist/${NODE_RUNTIME.version}/${file}`,
    checksumUrl: `https://nodejs.org/dist/${NODE_RUNTIME.version}/SHASUMS256.txt` };
}
export function verifyNodeArchive(bytes, checksums, asset) {
  const official = checksums.split(/\r?\n/).find(line => line.trim().endsWith(`  ${asset.file}`))?.trim().split(/\s+/)[0];
  if (official !== asset.sha256 || createHash('sha256').update(bytes).digest('hex') !== asset.sha256)
    throw new Error(`Official Node archive checksum mismatch for ${asset.file}`);
}
function contained(parent, child) {
  const relative = path.relative(parent, child);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Node staging path leaves its owned directory');
  return child;
}
async function cachedDownload(url, file, maxBytes) {
  if (existsSync(file)) return readFile(file);
  const response = await fetchWithRetry(url);
  if (!response.ok || !response.body) throw new Error(`Official Node download failed: HTTP ${response.status}`);
  const reader = response.body.getReader(); const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel(); throw new Error('Official Node download exceeded its byte limit'); }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks, total); await writeFile(file, bytes); return bytes;
}
export async function stageNodeRuntime(platform, arch) {
  platform = normalizePlatform(platform); arch = normalizeArch(arch);
  const asset = nodeRuntimeAsset(arch, platform);
  const cache = path.join(repository, 'node_modules', '.cache', 'node-runtime');
  const staging = path.join(repository, 'resources', 'packaging', 'node', platform);
  const target = contained(staging, path.join(staging, asset.arch));
  const stage = contained(staging, path.join(staging, `${asset.arch}.stage`));
  const extracted = contained(cache, path.join(cache, `${asset.platform}-${asset.arch}.extract`));
  await mkdir(cache, { recursive: true }); await mkdir(staging, { recursive: true });
  const sums = await cachedDownload(asset.checksumUrl, path.join(cache, `${asset.version}-SHASUMS256.txt`), 128 * 1024);
  const archive = path.join(cache, asset.file);
  const bytes = await cachedDownload(asset.url, archive, 100 * 1024 * 1024);
  verifyNodeArchive(bytes, sums.toString('utf8'), asset);
  // Every recursive mutation stays within these explicit, normalized build-owned directories.
  await rm(extracted, { recursive: true, force: true }); await mkdir(extracted, { recursive: true });
  await rm(stage, { recursive: true, force: true }); await mkdir(stage, { recursive: true });
  try {
    execFileSync(process.platform === 'win32' ? 'tar.exe' : 'tar', ['-xf', archive, '-C', extracted], { stdio: 'inherit' });
    const names = await readdir(extracted);
    if (names.length !== 1 || names[0] !== asset.archiveRoot) throw new Error('Unexpected official Node archive layout');
    const source = path.join(extracted, asset.archiveRoot);
    // Keep npm's complete dependency/license tree, the untouched Node executable and its notices.
    const windows = asset.platform === 'win32';
    const files = windows ? ['node.exe', 'node_modules'] : ['lib'];
    for (const file of [...files, 'LICENSE', 'README.md', 'CHANGELOG.md']) {
      await cp(path.join(source, file), path.join(stage, file), { recursive: true });
    }
    if (windows) {
      for (const file of ['npm', 'npm.cmd', 'npm.ps1', 'npx', 'npx.cmd', 'npx.ps1']) {
        if (existsSync(path.join(source, file))) await cp(path.join(source, file), path.join(stage, file));
      }
    } else {
      const bin = path.join(stage, 'bin');
      await mkdir(bin);
      await cp(path.join(source, 'bin/node'), path.join(bin, 'node'));
      // A dereferenced JS entry point resolves its own relative imports from the wrong folder.
      // Shims keep the original layout and work after moving the app or copying its private Node.
      const launchers = {
        npm: 'npm/bin/npm-cli.js',
        npx: 'npm/bin/npx-cli.js',
        corepack: 'corepack/dist/corepack.js'
      };
      for (const [name, entry] of Object.entries(launchers)) {
        if (!existsSync(path.join(stage, 'lib/node_modules', entry))) continue;
        await writeFile(path.join(bin, name),
          `#!/bin/sh\nbin=$(/usr/bin/dirname "$0")\nexec "$bin/node" "$bin/../lib/node_modules/${entry}" "$@"\n`,
          { mode: 0o755 });
      }
    }
    const npmPackage = asset.platform === 'win32'
      ? path.join(stage, 'node_modules/npm/package.json')
      : path.join(stage, 'lib/node_modules/npm/package.json');
    const npm = JSON.parse(await readFile(npmPackage, 'utf8'));
    await writeFile(path.join(stage, 'runtime.json'), JSON.stringify({ version: asset.version, platform: asset.platform, arch: asset.arch,
      npm: npm.version, source: asset.url, sha256: asset.sha256 }, null, 2) + '\n');
    await writeFile(path.join(stage, 'SHASUMS256.txt'), `${asset.sha256}  ${asset.file}\n`);
    await rm(target, { recursive: true, force: true }); await rename(stage, target);
    process.stdout.write(`Official Node ${asset.version} ${asset.platform}-${asset.arch} verified and staged with npm ${npm.version}.\n`);
    return target;
  } finally {
    await rm(extracted, { recursive: true, force: true }); await rm(stage, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { platform, arch } = parseTarget();
  await stageNodeRuntime(platform, arch);
}
