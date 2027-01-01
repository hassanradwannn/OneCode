import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { unzipSync } from 'fflate';

const [qa, assets, arch] = process.argv.slice(2);
if (process.platform !== 'darwin' || process.arch !== arch || !path.isAbsolute(qa) || !path.isAbsolute(assets)) {
  throw new Error('Run the capsule smoke with the native architecture and isolated absolute fixture paths');
}
const contents = path.join(qa, 'OneCode.app', 'Contents');
const resources = path.join(contents, 'Resources');
const contract = createRequire(import.meta.url)(path.join(resources, 'updater/hotfix-contract.cjs'));
const stem = path.join(assets, `OneCode-macOS-Hotfix-${arch}`);
const runtime = contract.runtime(JSON.parse(await fs.readFile(path.join(resources, 'updater/runtime.json'), 'utf8')));
const envelope = await fs.readFile(`${stem}.json`);
const manifest = contract.signedMacManifest(envelope);
if (!contract.compatibleBase(runtime, manifest) || manifest.arch !== arch ||
    await contract.hash(`${stem}.zip`) !== manifest.sha256) throw new Error('The published capsule does not fit the packaged base');
const entries = unzipSync(await fs.readFile(`${stem}.zip`));
if (Object.keys(entries).length !== manifest.files.length) throw new Error('Capsule file inventory differs');

async function boot(label, signed, rejection) {
  const profile = path.join(qa, label);
  const layers = path.join(profile, 'macos-application-layers');
  const directory = `${manifest.version}-${manifest.runtime.slice(0, 16)}`;
  const layer = path.join(layers, directory);
  await fs.mkdir(layer, { recursive: true });
  for (const file of manifest.files) {
    const destination = contract.location(layer, file.path);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, entries[file.path]);
  }
  await contract.verify(layer, manifest.files);
  await fs.writeFile(path.join(layer, contract.MAC_LAYER_MANIFEST), signed);
  await fs.writeFile(path.join(layers, 'active.json'), JSON.stringify({ schema: 2, version: manifest.version, runtime: runtime.id,
    baseVersion: runtime.baseVersion, directory, files: manifest.files }));
  const rollback = path.join(layers, 'rollback.json');
  await fs.writeFile(rollback, JSON.stringify({ schema: 1, active: null }));
  // The smoke uses a fresh profile and brings up the window without contacting a provider.
  await fs.writeFile(path.join(profile, 'config.json'), JSON.stringify({ ui: { autoConnect: false } }));
  const child = spawn(path.join(contents, 'MacOS', 'OneCode'), [], {
    env: { ...process.env, ONECODE_USER_DATA: profile }, stdio: 'ignore'
  });
  const stopped = once(child, 'exit');
  const version = rejection ? runtime.baseVersion : manifest.version;
  try {
    for (let attempt = 0; attempt < 120 && child.exitCode === null; attempt++) {
      const log = await fs.readFile(path.join(profile, 'app.log'), 'utf8').catch(() => '');
      if (log.includes('window loaded') && log.includes(`app version ${version}`)) {
        const retained = await fs.stat(rollback).then(() => true, () => false);
        if (rejection && retained && log.includes(rejection)) return;
        if (!rejection && !retained) return;
      }
      await delay(500);
    }
    throw new Error(`The ${label} update smoke did not reach the expected ready window`);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await stopped;
  }
}

await boot('signed-layer', envelope, null);
const invalid = JSON.parse(envelope.toString('utf8'));
invalid.signature = (invalid.signature.startsWith('A') ? 'B' : 'A') + invalid.signature.slice(1);
await boot('unverified-layer', Buffer.from(JSON.stringify(invalid)), 'macOS update signature did not verify');
console.log(`Verified signed macOS ${arch} layer startup and rejected tampered update signature.`);
