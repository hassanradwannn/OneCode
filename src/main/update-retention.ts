import path from 'node:path';
import * as sharedContract from '../../resources/updater/hotfix-contract.cjs';
import { validate as validateLinuxHandoff } from '../../resources/updater/linux-update-helper.cjs';
import { isNewer } from '../shared/types.js';
import { rawFs, rawPromises } from './rawfs.js';
import { applicationLayerDirectory } from './application-resources.js';

const contract = sharedContract.withFilesystem(rawFs);
const { lstat, readFile, readdir, realpath, rmdir, unlink } = rawPromises;
const VERSION = /^\d+\.\d+\.\d+$/;
const ROLLBACK = /^rollback-(\d+\.\d+\.\d+)-(\d{1,16})$/;
const LAYER = /^(\d+\.\d+\.\d+)-[a-f0-9]{16}$/;
const LAYER_STAGE = /^\.stage-(\d+\.\d+\.\d+)-[a-f0-9]{16}-[a-f0-9]{16}$/;

interface Installation {
  userData: string;
  version: string;
  channel: 'stable' | 'beta';
  installation: 'windows' | 'appimage' | 'deb' | 'macos';
  executable: string;
  /** The archive selected by the immutable bootstrap for this running app. */
  activeLayer?: string;
  /** A staged composite can still need a download from an older release. */
  protectedVersions: readonly string[];
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? path.normalize(left).toLowerCase() === path.normalize(right).toLowerCase()
    : path.normalize(left) === path.normalize(right);
}

async function metadata(file: string): Promise<Record<string, unknown> | null> {
  contract.noLinks(file);
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) throw new Error('An update receipt could not be verified');
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('An update receipt could not be verified');
    return value as Record<string, unknown>;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

async function ownedDirectory(directory: string): Promise<boolean> {
  try {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(await realpath(directory), path.resolve(directory))) return false;
    contract.noLinks(directory);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

/** Inspect first, then unlink only app-owned entries. Unknown files, symlinks and junctions
 * leave the directory alone. No recursive removal can follow a redirected path. */
async function retireDirectory(root: string, name: string, fileAllowed: (name: string) => boolean,
  directoryAllowed: (name: string) => boolean, canContinue: () => boolean): Promise<boolean> {
  const target = path.resolve(root, name);
  if (!samePath(path.dirname(target), root) || !await ownedDirectory(target)) return false;
  const files: string[] = [], directories: string[] = [];
  async function inspect(directory: string, prefix: string): Promise<boolean> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix + entry.name, full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) return false;
      contract.location(target, relative);
      if (entry.isDirectory()) {
        if (!directoryAllowed(relative) || !await inspect(full, relative + '/')) return false;
      } else if (!entry.isFile() || !fileAllowed(relative)) return false;
      else files.push(full);
    }
    directories.push(directory);
    return true;
  }
  if (!await inspect(target, '') || !canContinue()) return false;
  for (const file of files) {
    contract.noLinks(file);
    await unlink(file);
  }
  for (const directory of directories) {
    contract.noLinks(directory);
    await rmdir(directory);
  }
  return true;
}

const payloadDirectory = (name: string): boolean => /^(?:extension|skills)(?:\/.*)?$/.test(name) || name === 'updater';

type Success = { version: string; at: number };
async function confirmedUpdate(owner: Installation, updates: string): Promise<Success | 'waiting' | null> {
  if (owner.installation === 'windows') {
    const pending = await metadata(path.join(updates, 'handoff.json'));
    if (pending && pending.status !== 'failed') return 'waiting';
    const prior = await metadata(path.join(updates, 'last-success.json'));
    if (!prior || prior.status !== 'success' || (prior.schema !== 1 && prior.schema !== 2 && prior.schema !== 3) ||
        (prior.channel ?? 'stable') !== owner.channel ||
        typeof prior.executable !== 'string' || !samePath(prior.executable, owner.executable) ||
        (prior.userData !== undefined && (typeof prior.userData !== 'string' || !samePath(prior.userData, owner.userData))) ||
        typeof prior.version !== 'string' || !VERSION.test(prior.version) || isNewer(prior.version, owner.version) ||
        typeof prior.at !== 'number' || !Number.isSafeInteger(prior.at) || prior.at <= 0 ||
        pending && (typeof pending.at !== 'number' || prior.at >= pending.at)) return null;
    return { version: prior.version, at: prior.at };
  }
  if (owner.installation === 'macos') {
    if (!owner.activeLayer) return null;
    const layers = applicationLayerDirectory(owner.userData, 'darwin');
    if (await metadata(path.join(layers, 'launching.json')) || await metadata(path.join(layers, 'rollback.json'))) return 'waiting';
    const active = await metadata(path.join(layers, 'active.json'));
    if (active?.version !== owner.version || typeof active.directory !== 'string' || !LAYER.test(active.directory) ||
        !samePath(path.join(layers, active.directory), owner.activeLayer)) return null;
    return { version: owner.version, at: Date.now() };
  }
  const raw = await metadata(path.join(updates, 'linux-handoff.json'));
  if (!raw) return null;
  const record = validateLinuxHandoff(raw);
  if (record.channel !== owner.channel || record.installation !== owner.installation ||
      !samePath(record.executable, owner.executable) || !samePath(record.userData, owner.userData)) return null;
  if (record.status === 'failed') return null;
  if (record.status !== 'ready') return 'waiting';
  return isNewer(record.version, owner.version) ? null : record;
}

async function retireApplicationLayers(owner: Installation, confirmed: Success, canContinue: () => boolean,
  retire: typeof retireDirectory): Promise<number> {
  const platform = owner.installation === 'macos' ? 'darwin' : 'linux';
  const layers = applicationLayerDirectory(owner.userData, platform);
  if (!await ownedDirectory(layers) || await metadata(path.join(layers, 'launching.json'))) return 0;
  const rollback = await metadata(path.join(layers, 'rollback.json'));
  // The bootstrap still owns these receipts until its selected application has confirmed startup.
  if (rollback) return 0;
  const activeFile = path.join(layers, 'active.json');
  const active = await metadata(activeFile);
  const running = owner.activeLayer;
  if (active) {
    if (active.schema !== 2 || typeof active.version !== 'string' || !VERSION.test(active.version) ||
        typeof active.runtime !== 'string' || !/^[a-f0-9]{64}$/.test(active.runtime) ||
        typeof active.directory !== 'string' || active.directory !== `${active.version}-${active.runtime.slice(0, 16)}`) return 0;
    if (running) {
      if (!samePath(path.join(layers, active.directory), running)) return 0;
    } else if (confirmed.version === owner.version && isNewer(confirmed.version, active.version) && canContinue()) {
      // A confirmed full installation superseded this older layer. Its receipt must stop
      // selecting it before the recovered cache can remove the directory.
      contract.noLinks(activeFile);
      await unlink(activeFile);
    } else return 0;
  } else if (running) return 0;
  let removed = 0;
  for (const name of await readdir(layers)) {
    if (!canContinue()) break;
    const match = LAYER.exec(name) ?? LAYER_STAGE.exec(name);
    if (!match || isNewer(match[1]!, confirmed.version) ||
        (running && samePath(path.join(layers, name), running))) continue;
    if (await retire(layers, name, file => contract.mutable(file, platform) ||
      (platform === 'darwin' && file === contract.MAC_LAYER_MANIFEST), payloadDirectory, canContinue)) removed++;
  }
  return removed;
}

/** Only a confirmed successor can retire completed update storage in its own profile. */
export async function retireUpdateStorage(owner: Installation, canContinue: () => boolean): Promise<{
  waiting: boolean; stages: number; snapshots: number; failures: number;
}> {
  const result = { waiting: false, stages: 0, snapshots: 0, failures: 0 };
  const updates = path.join(owner.userData, 'updates');
  if (!await ownedDirectory(updates) || !canContinue()) return result;
  const confirmed = await confirmedUpdate(owner, updates);
  if (confirmed === 'waiting') return { ...result, waiting: true };
  if (!confirmed) return result;
  const windows = owner.installation === 'windows';
  const mac = owner.installation === 'macos';
  const platform = windows ? 'win32' : mac ? 'darwin' : 'linux';
  if (!windows) {
    const layers = applicationLayerDirectory(owner.userData, platform);
    if (await metadata(path.join(layers, 'launching.json')) || await metadata(path.join(layers, 'rollback.json')))
      return { ...result, waiting: true };
  }
  const retire: typeof retireDirectory = async (...args) => {
    try { return await retireDirectory(...args); }
    catch { result.failures++; return false; }
  };
  const prefix = owner.channel === 'beta' ? 'OneCode-Beta-' : 'OneCode-';
  const artifact = new RegExp(windows
    ? `^${prefix}(?:Setup-(?:x64|arm64)\\.exe|Base-(?:x64|arm64)\\.json|Hotfix-(?:x64|arm64)\\.(?:zip|json))(?:\\.part)?$`
    : mac ? `^${prefix}macOS-Hotfix-(?:x64|arm64)\\.(?:zip|json)(?:\\.part)?$`
      : `^${prefix}Linux-(?:(?:x64|arm64)\\.AppImage|Base-(?:x64|arm64)\\.json|Hotfix-(?:x64|arm64)\\.(?:zip|json))(?:\\.part)?$`);
  const stageFile = (name: string) => artifact.test(name) || name === 'hotfix-manifest.json' ||
    (name.startsWith('hotfix-payload/') && contract.mutable(name.slice('hotfix-payload/'.length), platform));
  const stageDirectory = (name: string) => name === 'hotfix-payload' ||
    (name.startsWith('hotfix-payload/') && payloadDirectory(name.slice('hotfix-payload/'.length)));
  const protectedVersions = new Set(owner.protectedVersions);
  // Recovery of a failed composite can still need its older complete base and rollback snapshot.
  const pending = windows && await metadata(path.join(updates, 'handoff.json'));
  if (pending) {
    if (pending.status !== 'failed') return { ...result, waiting: true };
    if (typeof pending.version === 'string') protectedVersions.add(pending.version);
    if (typeof pending.baseVersion === 'string') protectedVersions.add(pending.baseVersion);
  }
  for (const name of await readdir(updates)) {
    if (!canContinue()) return result;
    if (VERSION.test(name) && !isNewer(name, confirmed.version) && !protectedVersions.has(name) &&
        await retire(updates, name, stageFile, stageDirectory, canContinue)) result.stages++;
    const backup = windows && ROLLBACK.exec(name);
    if (backup && !isNewer(backup[1]!, confirmed.version) && Number(backup[2]) <= confirmed.at &&
        await retire(updates, name, file => contract.mutable(file, 'win32'), payloadDirectory, canContinue)) result.snapshots++;
  }
  if (!windows && canContinue()) result.snapshots += await retireApplicationLayers(owner, confirmed, canContinue, retire);
  return result;
}
