import { randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import type { Artifact, ArtifactRevision } from '../../shared/artifact.js';
import { isWindowsReplacementBusy, replaceDurableFile } from '../durable.js';
import { getSession, sessionsRoot, withSessionMutationFence } from '../session/store.js';

export interface ArtifactRecord {
  artifact: Artifact;
  revisions: ArtifactRevision[];
}

const ARTIFACT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SESSION_ID = /^[0-9a-z-]{8,64}$/i;
const MAX_RECORD_BYTES = 16 * 1024 * 1024;

export class ArtifactRevisionConflictError extends Error {
  constructor(public readonly expectedRevision: number, public readonly actualRevision: number) {
    super(`Artifact changed from revision ${expectedRevision} to ${actualRevision}. Reload it before applying this edit.`);
    this.name = 'ArtifactRevisionConflictError';
  }
}

export function isArtifactId(value: string): boolean {
  return ARTIFACT_ID.test(value);
}

function assertIds(sessionId: string, artifactId?: string): void {
  if (!SESSION_ID.test(sessionId)) throw new Error('Invalid session id');
  if (artifactId !== undefined && !isArtifactId(artifactId)) throw new Error('Invalid artifact id');
}

function artifactsDir(sessionId: string): string {
  assertIds(sessionId);
  const root = sessionsRoot();
  if (!root) throw new Error('Session storage is unavailable');
  return path.join(root, sessionId, 'artifacts');
}

function artifactPath(sessionId: string, artifactId: string): string {
  assertIds(sessionId, artifactId);
  return path.join(artifactsDir(sessionId), `${artifactId}.json`);
}

function isRecord(value: unknown, artifactId?: string): value is ArtifactRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<ArtifactRecord>;
  if (!record.artifact || !Array.isArray(record.revisions) || !record.revisions.length) return false;
  if (!ARTIFACT_ID.test(record.artifact.id) || record.artifact.id !== (artifactId ?? record.artifact.id)) return false;
  const head = record.revisions.find(revision => revision.revision === record.artifact!.headRevision);
  return !!head && head.artifactId === record.artifact.id;
}

async function readRecordFile(file: string, artifactId?: string): Promise<ArtifactRecord | null> {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RECORD_BYTES) return null;
    const value = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
    return isRecord(value, artifactId) ? value : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** A locked catalog can keep serving its old revision while a newer immutable
 * record is published. Its existing name remains the artifact's index entry. */
async function readArtifactHead(file: string, artifactId: string): Promise<{
  record: ArtifactRecord | null; snapshots: string[];
}> {
  const directory = `${file}.revisions`;
  for (let attempt = 0; attempt < 2; attempt++) {
    let names: string[];
    try { names = await fs.readdir(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      names = [];
    }
    const snapshots = names.filter(name => /^[1-9]\d{0,14}\.json$/.test(name))
      .sort((a, b) => Number(b.slice(0, -5)) - Number(a.slice(0, -5)))
      .map(name => path.join(directory, name));
    if (!snapshots.length) return { record: await readRecordFile(file, artifactId), snapshots };
    const latest = snapshots[0]!;
    const record = await readRecordFile(latest, artifactId);
    if (record?.artifact.headRevision === Number(path.basename(latest, '.json'))) return { record, snapshots };
    // A concurrent edit can retire a snapshot after readdir. Resolve the new
    // head again rather than silently returning the older catalog.
  }
  throw new Error('Latest artifact revision is unavailable');
}

async function writeRecordAtomic(file: string, record: ArtifactRecord, createOnly = false): Promise<void> {
  const encoded = JSON.stringify(record);
  if (Buffer.byteLength(encoded, 'utf8') > MAX_RECORD_BYTES) throw new Error('Artifact history is too large to retain safely');
  await fs.mkdir(path.dirname(file), { recursive: true });
  if (createOnly) {
    try { await fs.lstat(file); throw new Error('Artifact already exists'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  let created = false;
  try {
    const handle = await fs.open(temporary, 'wx'); created = true;
    try { await handle.writeFile(encoded, 'utf8'); await handle.sync(); } finally { await handle.close(); }
    if (createOnly) {
      try { await fs.lstat(file); throw new Error('Artifact already exists'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    if (createOnly) {
      try { await fs.link(temporary, file); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Artifact already exists');
        await fs.copyFile(temporary, file, constants.COPYFILE_EXCL);
      }
      await fs.rm(temporary, { force: true }); created = false;
    } else { await replaceDurableFile(temporary, file); created = false; }
  } finally {
    if (created) await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function readArtifactRecord(sessionId: string, artifactId: string): Promise<ArtifactRecord | null> {
  assertIds(sessionId, artifactId);
  if (!await getSession(sessionId)) return null;
  return (await readArtifactHead(artifactPath(sessionId, artifactId), artifactId)).record;
}

export async function listArtifactRecords(sessionId: string): Promise<ArtifactRecord[]> {
  assertIds(sessionId);
  if (!await getSession(sessionId)) return [];
  let entries;
  try { entries = await fs.readdir(artifactsDir(sessionId), { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const records = await Promise.all(entries
    .filter(entry => entry.isFile() && ARTIFACT_ID.test(entry.name.replace(/\.json$/i, '')) && entry.name.endsWith('.json'))
    .map(async entry => (await readArtifactHead(path.join(artifactsDir(sessionId), entry.name), entry.name.slice(0, -5))).record));
  return records.filter((record): record is ArtifactRecord => record !== null);
}

export async function createArtifactRecord(record: ArtifactRecord): Promise<ArtifactRecord> {
  assertIds(record.artifact.sessionId, record.artifact.id);
  return withSessionMutationFence(record.artifact.sessionId, async () => {
    await writeRecordAtomic(artifactPath(record.artifact.sessionId, record.artifact.id), record, true);
    return record;
  });
}

export async function updateArtifactRecord(
  sessionId: string, artifactId: string, expectedRevision: number,
  update: (current: ArtifactRecord) => ArtifactRecord
): Promise<ArtifactRecord> {
  assertIds(sessionId, artifactId);
  return withSessionMutationFence(sessionId, async () => {
    const file = artifactPath(sessionId, artifactId);
    const { record: current, snapshots } = await readArtifactHead(file, artifactId);
    if (!current) throw new Error('Artifact was not found');
    if (current.artifact.headRevision !== expectedRevision) {
      throw new ArtifactRevisionConflictError(expectedRevision, current.artifact.headRevision);
    }
    const next = update(current);
    if (next.artifact.id !== artifactId || next.artifact.sessionId !== sessionId) throw new Error('Artifact identity cannot change');
    if (next.artifact.headRevision !== expectedRevision + 1 || !Number.isSafeInteger(next.artifact.headRevision))
      throw new Error('Artifact revision must advance by one');
    if (!snapshots.length) {
      try { await writeRecordAtomic(file, next); return next; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).syscall !== 'rename' || !isWindowsReplacementBusy(error)) throw error;
      }
    }
    // Never unlink or overwrite a file Windows refuses to replace. This fresh,
    // exclusively committed snapshot includes the retained revision history.
    await writeRecordAtomic(path.join(`${file}.revisions`, `${next.artifact.headRevision}.json`), next, true);
    await Promise.all(snapshots.map(snapshot => fs.rm(snapshot, { force: true }).catch(() => undefined)));
    return next;
  });
}
