import { createHash } from 'node:crypto';
import { constants, promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';
import type { Root } from '../../shared/types.js';
import type { ChatProvider } from '../../shared/chat-provider.js';
import type { LocalVideoSource } from '../../shared/artifact.js';
import { nativePathIdentity, resolvePath } from '../sandbox.js';
import { requirePendingPresentation, writePresentation } from './presentation.js';

function fileFingerprint(real: string, stat: BigIntStats): string {
  return createHash('sha256').update(JSON.stringify([nativePathIdentity(real), stat.dev.toString(), stat.ino.toString(),
    stat.size.toString(), stat.mtimeNs.toString(), stat.ctimeNs.toString()])).digest('hex');
}

/** Opens the same approved video for publication or for a playback request. */
export async function openApprovedVideo(roots: readonly Root[], file: string, expected?: LocalVideoSource) {
  const resolved = await resolvePath(roots, file);
  const handle = await fs.open(resolved.real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await handle.stat({ bigint: true });
    const bytes = Number(before.size);
    if (!before.isFile() || bytes <= 0 || !Number.isSafeInteger(bytes)) throw new Error('Use a completed MP4 or WebM video');
    const fingerprint = fileFingerprint(resolved.real, before);
    if (expected && (expected.fingerprint !== fingerprint || expected.bytes !== bytes)) throw new Error('The saved video changed');
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const ext = path.extname(resolved.real).toLowerCase();
    const mimeType = ext === '.mp4' && bytesRead >= 12 && header.toString('ascii', 4, 8) === 'ftyp' ? 'video/mp4'
      : ext === '.webm' && bytesRead >= 4 && header.readUInt32BE(0) === 0x1a45dfa3 ? 'video/webm' : null;
    if (!mimeType || expected && expected.mimeType !== mimeType) throw new Error('Use an MP4 or WebM video with a matching container');
    const checked = await resolvePath(roots, resolved.virtual);
    const [after, held] = await Promise.all([fs.lstat(checked.real, { bigint: true }), handle.stat({ bigint: true })]);
    if (!after.isFile() || fileFingerprint(checked.real, after) !== fingerprint || fileFingerprint(resolved.real, held) !== fingerprint)
      throw new Error('The saved video changed');
    const source: LocalVideoSource = { virtualPath: resolved.virtual, fingerprint, bytes, mimeType };
    return { handle, source };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function presentVideo(sessionId: string, id: string, provider: ChatProvider, roots: readonly Root[], file: string) {
  const pending = await requirePendingPresentation(sessionId, id, 'video', provider);
  const { handle, source } = await openApprovedVideo(roots, file);
  await handle.close();
  const result = { ...pending, status: 'ready' as const };
  await writePresentation(sessionId, result, undefined, source);
  return result;
}
