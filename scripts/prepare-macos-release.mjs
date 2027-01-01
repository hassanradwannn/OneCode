import { createHash, createPrivateKey, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { extractFile } from '@electron/asar';
import { zipSync } from 'fflate';
import contract from '../resources/updater/hotfix-contract.cjs';

const [operation, outputArg, arch, compatibleVersion] = process.argv.slice(2);
if (!['prepare', 'sign'].includes(operation) || !outputArg || !['x64', 'arm64'].includes(arch)) {
  throw new Error('Usage: node scripts/prepare-macos-release.mjs prepare|sign <directory> <arm64|x64> [compatible-base-version]');
}
const output = path.resolve(outputArg);
const channel = process.env.ONECODE_BUILD_CHANNEL === 'beta' ? 'beta' : 'stable';
const prefix = channel === 'beta' ? 'OneCode-Beta' : 'OneCode';
const baseName = `${prefix}-macOS-Base-${arch}.json`;
const capsuleName = `${prefix}-macOS-Hotfix-${arch}`;
const unsigned = path.join(output, `${capsuleName}.unsigned.json`);
const checksum = data => createHash('sha256').update(data).digest('hex');

async function publishedBase(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Use the exact published complete base version');
  const tag = channel === 'beta' ? `beta-v${version}` : `v${version}`;
  const url = `https://github.com/hassanradwannn/OneCode/releases/download/${tag}/`;
  const read = async name => {
    const response = await fetch(url + name, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`macOS base fetch failed: ${name} (HTTP ${response.status})`);
    return Buffer.from(await response.arrayBuffer());
  };
  const [sumsFile, descriptor] = await Promise.all([read('SHA256SUMS.txt'), read(baseName)]);
  const sums = sumsFile.toString('utf8').split(/\r?\n/);
  const base = contract.baseRelease(JSON.parse(descriptor.toString('utf8')));
  if (base.platform !== 'darwin' || base.arch !== arch || base.version !== version ||
      (base.channel ?? 'stable') !== channel || !sums.includes(`${checksum(descriptor)}  ${baseName}`) ||
      !sums.includes(`${base.sha256}  ${base.installer}`)) throw new Error('macOS base is absent from its published checksum register');
  return base;
}

if (operation === 'prepare') {
  const product = channel === 'beta' ? 'OneCode Beta' : 'OneCode';
  const resources = path.join(output, arch === 'arm64' ? 'mac-arm64' : 'mac', `${product}.app`, 'Contents', 'Resources');
  const runtime = contract.runtime(JSON.parse(await fs.readFile(path.join(resources, 'updater/runtime.json'), 'utf8')));
  const version = JSON.parse(extractFile(path.join(resources, 'app.asar'), 'package.json')).version;
  if (runtime.platform !== 'darwin' || runtime.arch !== arch || runtime.baseVersion !== version ||
      (runtime.channel ?? 'stable') !== channel) throw new Error('macOS capsule inputs differ from the exact packaged runtime');
  await contract.verify(resources, runtime.files);

  const installer = `${prefix}-macOS-${arch}.dmg`;
  const dmg = path.join(output, installer);
  let base;
  if (compatibleVersion) base = await publishedBase(compatibleVersion);
  if (await fs.stat(dmg).then(stat => stat.isFile(), () => false)) {
    const complete = contract.baseRelease({ schema: 3, version, platform: 'darwin', arch, runtime: runtime.id, installer,
      sha256: await contract.hash(dmg), size: (await fs.stat(dmg)).size,
      ...(channel === 'beta' ? { channel, tag: `beta-v${version}` } : {}) });
    await fs.writeFile(path.join(output, baseName), JSON.stringify(complete));
    base ??= complete;
  }
  if (!base || !contract.compatibleBase(runtime, { platform: 'darwin', arch, runtime: base.runtime, base, channel }))
    throw new Error('macOS capsule needs a compatible complete base');

  const files = await contract.inventory(resources, name => contract.mutable(name, 'darwin'));
  const entries = {};
  for (const file of files) entries[file.path] = await fs.readFile(contract.location(resources, file.path));
  const bytes = zipSync(entries, { level: 9 });
  const archive = `${capsuleName}.zip`;
  const manifest = contract.manifest({ schema: 3, platform: 'darwin', version, arch, runtime: runtime.id, archive,
    sha256: checksum(bytes), size: bytes.length, files, base, channel });
  await fs.writeFile(path.join(output, archive), bytes);
  await fs.writeFile(unsigned, JSON.stringify(manifest));
  console.log(`Prepared macOS ${arch} capsule ${version} for complete base ${base.version}.`);
} else {
  const document = await fs.readFile(unsigned, 'utf8');
  const manifest = contract.manifest(JSON.parse(document));
  const archive = path.join(output, `${capsuleName}.zip`);
  if (manifest.platform !== 'darwin' || manifest.arch !== arch || (manifest.channel ?? 'stable') !== channel ||
      manifest.archive !== path.basename(archive) || await contract.hash(archive) !== manifest.sha256 ||
      (await fs.stat(archive)).size !== manifest.size) throw new Error('The macOS capsule does not match its preparer’s manifest');

  const parts = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 256) throw new Error('Expected a base64 PKCS#8 signing key on stdin');
    parts.push(chunk);
  }
  const keyBytes = Buffer.from(Buffer.concat(parts).toString('utf8').trim(), 'base64');
  let signature;
  try {
    const key = createPrivateKey({ key: keyBytes, format: 'der', type: 'pkcs8' });
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('The macOS update signer requires Ed25519');
    signature = sign(null, Buffer.from(document, 'utf8'), key).toString('base64');
  } finally {
    keyBytes.fill(0);
    for (const part of parts) part.fill(0);
  }
  const signed = Buffer.from(JSON.stringify({ document, signature }));
  contract.signedMacManifest(signed);
  await fs.writeFile(path.join(output, `${capsuleName}.json`), signed);
  const names = [`${capsuleName}.json`, `${capsuleName}.zip`];
  const descriptor = path.join(output, baseName);
  if (await fs.stat(descriptor).then(stat => stat.isFile(), () => false)) {
    const complete = contract.baseRelease(JSON.parse(await fs.readFile(descriptor, 'utf8')));
    const file = path.join(output, complete.installer);
    if (complete.platform !== 'darwin' || complete.arch !== arch || complete.version !== manifest.version ||
        complete.runtime !== manifest.runtime || (await fs.stat(file)).size !== complete.size ||
        await contract.hash(file) !== complete.sha256) throw new Error('The complete macOS package differs from its descriptor');
    names.push(baseName, complete.installer);
  }
  const sums = await Promise.all(names.sort().map(async name => `${await contract.hash(path.join(output, name))}  ${name}`));
  await fs.writeFile(path.join(output, `SHA256SUMS-darwin-${arch}.txt`), sums.join('\n') + '\n');
  console.log(`Signed and verified macOS ${arch} application capsule ${manifest.version}.`);
}
