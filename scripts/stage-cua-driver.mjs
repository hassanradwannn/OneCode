import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchWithRetry } from './fetch-retry.mjs';
import { parseTarget, tarExecutableForPlatform } from './packaging-targets.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const release = '0.91.0';
const upstream = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${release}/`;
const assets = {
  'win32-x64': ['windows-x86_64-binary.zip', '663faed3a91760a0a41f86246b5ad22cca34e4561986466e2a8edaed8e280f9f'],
  'win32-arm64': ['windows-arm64-binary.zip', 'a97c5a8ea7a7a2c3319925654232d1a2cbedf6c4439ccbe6a68a9a4cf72508d1'],
  'linux-x64': ['linux-x86_64-binary.tar.gz', 'c561b163cbb2503104718aa448587667e8f06ef2ca9d5de297a115e4a813eb9b'],
  'linux-arm64': ['linux-arm64-binary.tar.gz', '9cb4c86338ce25e5ca46deeb845d5146cfa6b26d4c01026ab18276afe256c7d7'],
  'darwin-x64': ['darwin-x86_64.tar.gz', 'aed3078394bc6a633c0bf4810388fe36863398804fb2fd6dcb3ce9b595276b5b'],
  'darwin-arm64': ['darwin-arm64.tar.gz', 'b8975e46f7ebca8258135c38bdd73a636b6d781c128fa24fab32b5022469110a']
};
const { platform, arch } = parseTarget();
if (platform === 'darwin' && process.platform !== 'darwin') throw new Error('Stage the signed macOS CUA bundle on macOS.');
const [asset, digest] = assets[`${platform}-${arch}`];
const cache = path.join(root, 'node_modules', '.cache', 'cua-driver');
const destination = path.join(root, 'resources', 'packaging', 'cua', platform, arch);
await mkdir(cache, { recursive: true });
await mkdir(destination, { recursive: true });

async function archive(name, expected) {
  const cached = path.join(cache, name);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const previous = await readFile(cached).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (previous && hash(previous) === expected) return cached;
  const response = await fetchWithRetry(upstream + name);
  if (!response.ok) throw new Error(`CUA Driver asset unavailable: ${name} (${response.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (hash(bytes) !== expected) throw new Error(`CUA Driver asset checksum mismatch: ${name}`);
  await writeFile(cached, bytes);
  return cached;
}

const driver = await archive(`cua-driver-rs-${release}-${asset}`, digest);
const skillsName = `cua-driver-rs-v${release}-skills`;
const skills = await archive(`${skillsName}.tar.gz`, '29fde9814726ad38e481d542e35246365b88585ec81fbdd457027f886d7d7fcb');
const temporary = await mkdtemp(path.join(cache, 'stage-'));
const files = platform === 'win32' ? ['cua-driver.exe', 'cua-driver-uia.exe'] : ['cua-driver'];
try {
  if (platform === 'darwin') {
    const archiveRoot = `cua-driver-rs-${release}-${asset.slice(0, -'.tar.gz'.length)}`;
    const bundleName = 'CuaDriver.app';
    execFileSync(tarExecutableForPlatform(), ['-xf', driver, '-C', temporary, `${archiveRoot}/${bundleName}`, `${archiveRoot}/THIRD_PARTY_NOTICES.md`]);
    const sourceBundle = path.join(temporary, archiveRoot, bundleName);
    const targetBundle = path.join(destination, bundleName);
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', sourceBundle]);
    await rm(targetBundle, { recursive: true, force: true });
    await cp(sourceBundle, targetBundle, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', targetBundle]);
    await copyFile(path.join(temporary, archiveRoot, 'THIRD_PARTY_NOTICES.md'), path.join(destination, 'THIRD_PARTY_NOTICES.md'));
  } else if (asset.endsWith('.zip') && process.platform !== 'win32') {
    const extractZip = (await import('extract-zip')).default;
    await extractZip(driver, { dir: temporary });
  } else execFileSync(tarExecutableForPlatform(), ['-xf', driver, '-C', temporary, ...files]);
  for (const name of platform === 'darwin' ? [] : files) {
    const target = path.join(destination, name);
    await copyFile(path.join(temporary, name), target);
    if (platform !== 'win32') await chmod(target, 0o755);
  }
  execFileSync(tarExecutableForPlatform(), ['-xf', skills, '-C', temporary]);
  const skillTarget = path.join(destination, 'skills', 'cua-driver');
  await mkdir(skillTarget, { recursive: true });
  for (const name of ['SKILL.md', 'README.md', 'RECORDING.md', 'BROWSER.md', 'MACOS.md', 'LINUX.md', 'RUNTIME.md', 'EMBEDDING.md', 'VISUAL.md', 'WINDOWS.md', 'WORKFLOW.md']) {
    await copyFile(path.join(temporary, skillsName, name), path.join(skillTarget, name));
  }
  await copyFile(path.join(root, 'docs', 'licenses', 'trycua-LICENSE'), path.join(destination, 'LICENSE'));
  await writeFile(path.join(destination, 'VERSION'), `${release}\n`);
  process.stdout.write(`CUA Driver ${release} verified for ${platform} ${arch}\n`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
