import { randomBytes } from 'node:crypto';
import path from 'node:path';
import * as sharedContract from '../../resources/updater/hotfix-contract.cjs';
import { app } from 'electron';
import { rawFs, rawPromises } from './rawfs.js';
import { applicationLayerDirectory } from './application-resources.js';

const contract = sharedContract.withFilesystem(rawFs);
const { copyFile, mkdir, readFile, rename, rm, writeFile, lstat } = rawPromises;

async function atomicJson(file: string, value: unknown): Promise<void> {
  const temp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
  await rename(temp, file);
}

async function existingActive(file: string): Promise<unknown | null> {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch { return null; }
}

/**
 * Activates a fully verified Linux application snapshot without mutating the AppImage or DEB.
 * The immutable bootstrap validates this same inventory again before executing it, and its
 * launching marker rolls back if the successor dies before a ready main window confirms startup.
 */
async function stageApplicationLayer(manifestFile: string, platform: 'linux' | 'darwin', replacementBase?: sharedContract.LinuxBaseRelease) {
  if (process.platform !== platform || !app.isPackaged) throw new Error('Application hotfixes require their matching packaged runtime');
  const bytes = await readFile(manifestFile);
  const manifest = platform === 'darwin' ? contract.signedMacManifest(bytes) : contract.manifest(JSON.parse(bytes.toString('utf8')));
  if (manifest.platform !== platform) throw new Error('The staged hotfix is for another platform');
  let runtimeId: string, baseVersion: string;
  if (replacementBase) {
    const base = contract.baseRelease(replacementBase);
    if (base.platform !== 'linux' || base.arch !== process.arch || !manifest.base ||
        (['version', 'platform', 'arch', 'runtime', 'installer', 'size', 'sha256'] as const).some(key => base[key] !== manifest.base![key]))
      throw new Error('The Linux hotfix differs from its verified replacement base');
    runtimeId = base.runtime; baseVersion = base.version;
  } else {
    const runtimeFile = path.join(process.resourcesPath, 'updater', 'runtime.json');
    const runtime = contract.runtime(JSON.parse(await readFile(runtimeFile, 'utf8')));
    if (runtime.platform !== platform || !runtime.baseVersion || !contract.compatibleBase(runtime, manifest))
      throw new Error('The hotfix does not match this complete runtime');
    runtimeId = runtime.id; baseVersion = runtime.baseVersion;
  }

  const payload = path.join(path.dirname(manifestFile), 'hotfix-payload');
  contract.noLinks(payload);
  await contract.verify(payload, manifest.files);

  const layers = applicationLayerDirectory(app.getPath('userData'), platform);
  contract.noLinks(layers);
  await mkdir(layers, { recursive: true });
  contract.noLinks(layers);
  const launching = path.join(layers, 'launching.json');
  const requireSettledLayer = async () => {
    try {
      await lstat(launching);
      throw new Error('The current application layer has not finished startup');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  };
  await requireSettledLayer();

  const directory = `${manifest.version}-${manifest.runtime.slice(0, 16)}`;
  const final = path.join(layers, directory);
  const stage = path.join(layers, `.stage-${directory}-${randomBytes(8).toString('hex')}`);
  contract.noLinks(stage);
  await mkdir(stage, { recursive: false, mode: 0o700 });
  try {
    for (const entry of manifest.files) {
      const source = contract.location(payload, entry.path), destination = contract.location(stage, entry.path);
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(source, destination);
    }
    await contract.verify(stage, manifest.files);
    if (platform === 'darwin') await writeFile(path.join(stage, contract.MAC_LAYER_MANIFEST), bytes, { mode: 0o600 });
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  return {
    async activate(handoff?: () => Promise<void>): Promise<void> {
      await requireSettledLayer();
      const activeFile = path.join(layers, 'active.json'), rollbackFile = path.join(layers, 'rollback.json');
      contract.noLinks(activeFile); contract.noLinks(rollbackFile); contract.noLinks(final); contract.noLinks(stage);
      const prior = await existingActive(activeFile), priorRollback = await existingActive(rollbackFile);
      // An earlier successful activation may already select this version on a
      // still-running predecessor. Preserve its exact snapshot for rollback.
      if ((prior as { directory?: string } | null)?.directory === directory) {
        await contract.verify(final, manifest.files);
        if (platform === 'darwin') {
          const signed = contract.location(final, contract.MAC_LAYER_MANIFEST);
          if (!(await readFile(signed)).equals(bytes)) throw new Error('The existing macOS layer signature differs');
        }
        await handoff?.();
        return;
      }
      await rm(final, { recursive: true, force: true });
      await rename(stage, final);
      try {
        await atomicJson(rollbackFile, { schema: 1, active: prior });
        await atomicJson(activeFile, { schema: 2, version: manifest.version, runtime: runtimeId, baseVersion, directory, files: manifest.files });
        await handoff?.();
      } catch (error) {
        if (prior === null) await rm(activeFile, { force: true }); else await atomicJson(activeFile, prior);
        if (priorRollback === null) await rm(rollbackFile, { force: true }); else await atomicJson(rollbackFile, priorRollback);
        throw error;
      }
    },
    async discard(): Promise<void> {
      contract.noLinks(stage);
      await rm(stage, { recursive: true, force: true });
    },
  };
}

export function stageLinuxHotfix(manifestFile: string, replacementBase?: sharedContract.LinuxBaseRelease) {
  return stageApplicationLayer(manifestFile, 'linux', replacementBase);
}

export function stageMacHotfix(manifestFile: string) {
  return stageApplicationLayer(manifestFile, 'darwin');
}

export async function activateLinuxHotfix(manifestFile: string, replacement?: {
  base: sharedContract.LinuxBaseRelease; replace: () => Promise<void>;
}): Promise<void> {
  const layer = await stageLinuxHotfix(manifestFile, replacement?.base);
  try { await layer.activate(replacement?.replace); }
  finally { await layer.discard().catch(() => undefined); }
}
