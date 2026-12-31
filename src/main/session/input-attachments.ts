import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { loadNativePackage } from '../native-package.js';
const sharp = loadNativePackage('sharp');
import { sessionsRoot } from './store.js';
import type { InputAttachment } from '../../shared/input.js';
import { injectableAttachments, MAX_INPUT_IMAGES, MAX_MESSAGE_ATTACHMENTS, MAX_MESSAGE_ATTACHMENT_BYTES } from '../../shared/input.js';
import { normalizeInputImage } from './input-images.js';

export const MAX_ATTACHMENT_BYTES = 512 * 1024 * 1024;
export const ATTACHMENT_CHUNK_BYTES = 512 * 1024;
const EXTENSION_MIME_TYPES: Record<string, string> = {
  '.md': 'text/markdown', '.markdown': 'text/markdown', '.txt': 'text/plain', '.log': 'text/plain',
  '.csv': 'text/csv', '.tsv': 'text/tab-separated-values', '.json': 'application/json', '.jsonl': 'application/x-ndjson',
  '.xml': 'application/xml', '.yaml': 'application/x-yaml', '.yml': 'application/x-yaml', '.toml': 'application/toml',
  '.ini': 'text/plain', '.cfg': 'text/plain', '.conf': 'text/plain', '.env': 'text/plain', '.rtf': 'application/rtf',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text', '.ods': 'application/vnd.oasis.opendocument.spreadsheet', '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.scss': 'text/x-scss',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.cjs': 'text/javascript', '.jsx': 'text/javascript',
  '.ts': 'text/typescript', '.tsx': 'text/typescript', '.py': 'text/x-python', '.java': 'text/x-java-source',
  '.c': 'text/x-c', '.h': 'text/x-c', '.cc': 'text/x-c++', '.cpp': 'text/x-c++', '.hpp': 'text/x-c++',
  '.cs': 'text/x-csharp', '.go': 'text/x-go', '.rs': 'text/x-rust', '.rb': 'text/x-ruby', '.php': 'application/x-httpd-php',
  '.swift': 'text/x-swift', '.kt': 'text/x-kotlin', '.sql': 'application/sql', '.sh': 'application/x-sh',
  '.bash': 'application/x-sh', '.ps1': 'text/plain', '.bat': 'text/plain', '.tex': 'application/x-tex', '.r': 'text/x-r',
  '.zip': 'application/zip', '.tar': 'application/x-tar', '.gz': 'application/gzip', '.tgz': 'application/gzip',
  '.7z': 'application/x-7z-compressed', '.rar': 'application/vnd.rar',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.heic': 'image/heic', '.heif': 'image/heif', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.m4v': 'video/x-m4v',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.opus': 'audio/opus', '.flac': 'audio/flac', '.aac': 'audio/aac'
};
export const attachmentSchema = z.object({ id: z.string().uuid(), name: z.string().min(1).max(255),
  size: z.number().int().nonnegative().max(MAX_ATTACHMENT_BYTES), mimeType: z.string().max(120).regex(/^[\w.+-]+\/[\w.+-]+$/),
  preview: z.string().max(32768).regex(/^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/).optional(),
  dimensions: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).optional() });
function directory(): string {
  const root = sessionsRoot();
  if (!root) throw new Error('Session storage is not ready');
  return path.join(path.dirname(root), 'input-attachments');
}
function fileFor(id: string): string { return path.join(directory(), z.string().uuid().parse(id)); }
/** Only explicit file selection, drop or clipboard paste writes here; bytes never inflate the durable outbox. */
let staging: Promise<unknown> = Promise.resolve();
export type AttachmentSource = string | { text: string } | { name: string; bytes: Uint8Array };
export function stageInputAttachment(source: AttachmentSource, retained: Set<string>): Promise<InputAttachment> {
  return stageInputAttachments([source], retained).then((attachments) => attachments[0]!);
}
/** Stage one renderer/file-picker batch under one quota/prune snapshot. */
export function stageInputAttachments(sources: AttachmentSource[], retained: Set<string>): Promise<InputAttachment[]> {
  const next = staging.then(() => stageBatch(sources, retained));
  staging = next.catch(() => undefined);
  return next;
}
async function stageBatch(sources: AttachmentSource[], retained: Set<string>): Promise<InputAttachment[]> {
  const dir = directory();
  await fs.mkdir(dir, { recursive: true });
  let used = 0;
  for (const name of await fs.readdir(dir)) {
    if (!/^[a-f0-9-]{36}$/.test(name)) continue;
    const file = fileFor(name), stat = await fs.stat(file);
    if (!retained.has(name) && Date.now() - stat.mtimeMs > 24 * 60 * 60 * 1000) {
      await fs.unlink(file); await fs.unlink(file + '.json').catch(() => undefined);
    } else used += stat.size;
  }
  const attachments: InputAttachment[] = [];
  for (const source of sources) {
    const staged = await stageOne(source, used);
    used += staged.size;
    attachments.push(staged);
  }
  return attachments;
}
async function stageOne(source: AttachmentSource, used: number): Promise<InputAttachment> {
  const stat = typeof source === 'string' ? await fs.stat(source) : null;
  const size = typeof source === 'string' ? stat!.size : 'text' in source ? Buffer.byteLength(source.text) : source.bytes.byteLength;
  if (stat && !stat.isFile()) throw new Error('Attach files individually; folders cannot be uploaded');
  if (size > MAX_ATTACHMENT_BYTES) throw new Error('Each attachment must be 512 MB or smaller');
  if (used + size > 2 * 1024 * 1024 * 1024) throw new Error('Attachment storage is full; finish or remove pending messages first');
  const name = typeof source === 'string' ? path.basename(source) : 'text' in source ? 'Attached text.txt' : path.basename(source.name);
  const attachment = attachmentSchema.parse({ id: randomUUID(), name, size, mimeType: EXTENSION_MIME_TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream' });
  const destination = fileFor(attachment.id);
  try {
    if (typeof source === 'string') {
      // Stream a fixed snapshot with an explicit byte ceiling even if the source grows.
      const input = await fs.open(source, 'r'), output = await fs.open(destination, 'wx');
      try {
        const buffer = Buffer.alloc(ATTACHMENT_CHUNK_BYTES);
        let offset = 0;
        while (offset < size) {
          const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
          if (!bytesRead) throw new Error('The attachment changed while being read; attach it again');
          let written = 0;
          while (written < bytesRead) written += (await output.write(buffer, written, bytesRead - written, offset + written)).bytesWritten;
          offset += bytesRead;
        }
        const after = await input.stat();
        if (after.size !== size || after.mtimeMs !== stat!.mtimeMs) throw new Error('The attachment changed while being read; attach it again');
      } finally { await input.close(); await output.close(); }
    } else await fs.writeFile(destination, 'text' in source ? source.text : source.bytes, { flag: 'wx' });
    if (attachment.mimeType.startsWith('image/') && size <= 12 * 1024 * 1024) {
      try {
        // libvips caches filename inputs after toBuffer() resolves, locking the
        // immutable original against retention on Windows. Own the bounded read
        // and close its handle before decoding, as image injection already does.
        const image = sharp(await readImageBytes(attachment), { limitInputPixels: 30_000_000, animated: false });
        const { autoOrient } = await image.metadata();
        if (autoOrient.width && autoOrient.height) attachment.dimensions = { width: autoOrient.width, height: autoOrient.height };
        const thumbnail = await image.rotate().resize({ width: 160, height: 160, fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 60 }).toBuffer();
        if (thumbnail.length <= 24000) attachment.preview = `data:image/webp;base64,${thumbnail.toString('base64')}`;
      } catch { /* Preview is presentation only; the original file remains unchanged for native validation. */ }
    }
    await fs.writeFile(destination + '.json', JSON.stringify(attachment), { flag: 'wx' });
    return attachment;
  } catch (error) { await fs.unlink(destination).catch(() => undefined); throw error; }
}
export function validateInputAttachments(attachments: InputAttachment[]): Promise<void> {
  const next = staging.then(() => validate(attachments));
  staging = next.catch(() => undefined);
  return next;
}
/** Resolve only validated staged membership, under the same lock as pruning. */
export function normalizeInputAttachments(attachments: InputAttachment[]) {
  const next = staging.then(async () => {
    if (!injectableAttachments(attachments)) throw new Error(`Inject up to ${MAX_INPUT_IMAGES} PNG, JPEG, WebP or GIF images`);
    await validate(attachments);
    const images = [];
    for (const attachment of attachments) {
      images.push(await normalizeInputImage(await readImageBytes(attachment), attachment.name));
    }
    return images;
  });
  staging = next.catch(() => undefined);
  return next;
}

/** Renderer-safe preview of one already staged image. The renderer receives image bytes only,
 * never the staging path. Re-read and validate the durable metadata so a guessed/stale id cannot
 * turn this into an arbitrary file read. */
export async function previewInputAttachment(id: string): Promise<string | null> {
  const file = fileFor(id);
  let attachment: InputAttachment;
  try { attachment = attachmentSchema.parse(JSON.parse(await fs.readFile(file + '.json', 'utf8'))); }
  catch { return null; }
  if (attachment.id !== id || !attachment.mimeType.startsWith('image/') || attachment.size > 12 * 1024 * 1024) return null;
  try {
    const bytes = await readImageBytes(attachment);
    const preview = await sharp(bytes, { limitInputPixels: 30_000_000, animated: false }).rotate()
      .resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 86 }).toBuffer();
    if (preview.length > 4 * 1024 * 1024) return null;
    return `data:image/webp;base64,${preview.toString('base64')}`;
  } catch { return null; }
}
/** The caller owns the claimed input. Validate staged membership before reading its bytes. */
export function readStagedInputAttachment(attachment: InputAttachment, limit: number): Promise<Buffer> {
  const next = staging.then(async () => {
    await validate([attachment]);
    return readAttachmentBytes(attachment, limit);
  });
  staging = next.catch(() => undefined);
  return next;
}

function readImageBytes(attachment: InputAttachment): Promise<Buffer> {
  if (attachment.size > 12 * 1024 * 1024) throw new Error('Images for injection must be 12 MB or smaller');
  return readAttachmentBytes(attachment, 12 * 1024 * 1024);
}

async function readAttachmentBytes(attachment: InputAttachment, limit: number): Promise<Buffer> {
  if (attachment.size > limit) throw new Error('Attachment exceeds its read limit');
  const handle = await fs.open(fileFor(attachment.id), 'r');
  try {
    if ((await handle.stat()).size !== attachment.size) throw new Error('Attachment changed; attach it again');
    const bytes = Buffer.alloc(attachment.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('Attachment read incomplete');
      offset += bytesRead;
    }
    return bytes;
  } finally { await handle.close(); }
}
async function validate(attachments: InputAttachment[]): Promise<void> {
  if (attachments.length > MAX_MESSAGE_ATTACHMENTS || attachments.reduce((sum, file) => sum + file.size, 0) > MAX_MESSAGE_ATTACHMENT_BYTES) {
    throw new Error(`Attach up to ${MAX_MESSAGE_ATTACHMENTS} files and 2 GB per message`);
  }
  for (const attachment of attachments) {
    const file = fileFor(attachment.id);
    const stored = attachmentSchema.parse(JSON.parse(await fs.readFile(file + '.json', 'utf8')));
    if (JSON.stringify(stored) !== JSON.stringify(attachmentSchema.parse(attachment)) || (await fs.stat(file)).size !== attachment.size) throw new Error('Attachment is missing or changed; attach it again');
    // Admission renews the draft age under the same lock as pruning; a fresh
    // outbox commit cannot lose its bytes to an older concurrent cleanup snapshot.
    const now = new Date(); await fs.utimes(file, now, now);
  }
}
/** Caller must first prove exact claimed input ownership and membership. */
export async function readInputAttachmentChunk(attachment: InputAttachment, offset: number): Promise<string> {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > attachment.size || offset % ATTACHMENT_CHUNK_BYTES !== 0) throw new Error('Invalid attachment offset');
  const handle = await fs.open(fileFor(attachment.id), 'r');
  try {
    if ((await handle.stat()).size !== attachment.size) throw new Error('Attachment changed');
    const buffer = Buffer.alloc(Math.min(ATTACHMENT_CHUNK_BYTES, attachment.size - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    if (bytesRead !== buffer.length) throw new Error('Attachment read incomplete');
    return buffer.toString('base64');
  } finally { await handle.close(); }
}
