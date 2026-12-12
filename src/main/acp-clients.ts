import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readDurable, writeDurableNow } from './durable.js';

const NAME = 'acp-clients';
const client = z.object({ id: z.string().uuid(), name: z.string().min(1).max(80),
  hash: z.string().regex(/^[0-9a-f]{64}$/u) }).strict();
const registry = z.array(client).max(32).refine(rows => new Set(rows.map(row => row.id)).size === rows.length);
const hash = (secret: string) => createHash('sha256').update(secret).digest();
const secretFile = (profile: string, id: string) => path.join(profile, 'control-api', 'acp-client-' + id);
let changes = Promise.resolve<unknown>(undefined);

async function clients() {
  return registry.parse(await readDurable<unknown>(NAME, { strict: true }) ?? []);
}

function change<T>(work: () => Promise<T>): Promise<T> {
  const result = changes.then(work);
  changes = result.catch(() => undefined);
  return result;
}

export async function acpClients() {
  return (await clients()).map(({ id, name }) => ({ id, name }));
}

export function pairAcpClient(profile: string, name: string): Promise<{ id: string; name: string }> {
  return change(async () => {
    const rows = await clients();
    if (rows.length >= 32) throw new Error('Remove an ACP pairing before adding another.');
    const id = randomUUID(), secret = randomBytes(32).toString('base64url');
    const row = client.parse({ id, name, hash: hash(secret).toString('hex') });
    const file = secretFile(profile, id);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, secret + '\n', { flag: 'wx', mode: 0o600 });
    try { await writeDurableNow(NAME, [...rows, row]); }
    catch (error) {
      await rm(file, { force: true }).catch(() => undefined);
      throw error;
    }
    return { id, name };
  });
}

export function revokeAcpClient(profile: string, id: string): Promise<void> {
  return change(async () => {
    const rows = await clients();
    if (!rows.some(row => row.id === id)) return;
    await writeDurableNow(NAME, rows.filter(row => row.id !== id));
    await rm(secretFile(profile, id), { force: true });
  });
}

export async function authenticateAcpClient(bearer: string): Promise<string | null> {
  const match = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/u.exec(bearer);
  if (!match) return null;
  const row = (await clients()).find(row => row.id === match[1]);
  return row && timingSafeEqual(hash(match[2]!), Buffer.from(row.hash, 'hex')) ? row.id : null;
}
