import { chatScheduler } from '../chat-schedules.js';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHmac, randomBytes } from 'node:crypto';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { recordedProviderFileLink } from '../provider-file-links.js';
import { listWorkspaceDeliverables, readWorkspaceArchive, readWorkspaceDocument } from '../workspace-links.js';
import { readTurnChanges } from '../session/turn-changes.js';
import { effectiveCapabilities, getConfig } from '../config.js';
import { recordedReplyImage } from '../provider-reply-images.js';
import { PairingRefused, RemoteAuth } from './auth.js';
import { RemoteOperations } from './operations.js';
import { remoteAction, remoteActionSchema } from './actions.js';
import { PrivateServe, RemoteRouteConflict } from '../tunnel/tailscale-serve.js';
import { RelayRemote } from '../tunnel/relay-remote.js';
import { RELAY_HEALTH } from '../../shared/relay-protocol.js';
import { readDurable, writeDurableNow } from '../durable.js';
import { CHAT_PROVIDERS, chatProviderLabel } from '../../shared/chat-provider.js';
import { APP_VERSION } from '../version.js';
import { getChatModels } from '../chat-models.js';
import { remotePreferences } from './preferences.js';
import { RequestError, projectInput } from '../control-reads.js';
import { listInputs } from '../session/input.js';
import { remoteRead } from './views.js';
import { getSecret, setSecret } from '../secrets.js';
import { readArtifact } from '../artifacts/service.js';
import { getSession, readAsset, readEvents, readToolEditReview } from '../session/store.js';
import { PreviewDocuments, ARTIFACT_DOCUMENT_CSP } from '../artifacts/preview-documents.js';
import { previewInputAttachment, stageInputAttachment } from '../session/input-attachments.js';
import { listManagedSkills } from '../skills.js';
import { prepareNativeVideoPlayback, preparePresentedVideoPlayback, readNativeVideoPlaybackChunk, releaseNativeVideoPlayback, streamLocalVideo } from '../native-media.js';
import type { RemoteBootstrap, RemoteStatus, RemoteTransport } from '../../shared/remote.js';
import type { TailscaleSetupAction } from '../../shared/tailscale-setup.js';
import { TailscaleNotReady, TailscaleSetupRequired } from '../tunnel/tailscale-prerequisites.js';
import { requestTailscaleSetup } from '../tunnel/tailscale-setup.js';
import { listProjects } from '../projects.js';
import type { WorkbenchBrowserController } from '../workbench-browser.js';
import type { WorkbenchBrowserContext, WorkbenchBrowserState } from '../../shared/workbench-browser.js';
import { browserControl } from '../browser-control.js';

const auth = new RemoteAuth(), operations = new RemoteOperations();
let workbench: WorkbenchBrowserController | null = null;
export function configureRemoteWorkbench(browser: WorkbenchBrowserController): void { workbench = browser; }
const previews = new PreviewDocuments();
const playbacks = new Map<string, { owner: string; sessionId: string; expires: number; streaming?: true }>();
async function retirePlaybacks(owner?: string): Promise<void> {
  for (const [token, row] of playbacks) if (!owner || row.owner === owner || row.expires < Date.now()) {
    playbacks.delete(token); await releaseNativeVideoPlayback(row.sessionId, token).catch(() => undefined);
  }
}
let listener: http.Server | null = null, serve: PrivateServe | RelayRemote | null = null, url: string | null = null, ready = false, enabled = false, error: string | null = null;
let transport: RemoteTransport = 'tailscale';
let watcher: NodeJS.Timeout | null = null, verifying: Promise<void> | null = null, terminal = false, routeVerifiedAt = 0;
let accessKey: string | null = null;
let canRefreshLink = false;
let lifecycle = Promise.resolve();
let setup: TailscaleSetupAction | undefined, setupRetry: NodeJS.Timeout | undefined;
let routeRetry = false;
const assetRoot = path.resolve(__dirname, '../remote');
const gzipAsync = promisify(gzip);
const compressedAssets = new Map<string, Promise<Buffer>>();
const COMPRESSIBLE_REMOTE_ASSET = /\.(?:css|js)$/i;
const ROUTE_VERIFY_INTERVAL_MS = 5_000;
const ROUTE_VERIFY_MAX_AGE_MS = 10_000;
function acceptsGzip(value: string | string[] | undefined): boolean {
  return typeof value === 'string' && value.split(',').some(token => /^\s*gzip(?:\s*;\s*q=(?!0(?:\.0*)?\b)[0-9.]+)?\s*$/i.test(token));
}
export function remoteStaticCacheControl(pathname: string): string {
  return pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-store';
}
async function remoteStaticBody(file: string, bytes: Buffer, acceptEncoding: string | string[] | undefined): Promise<{ body: Buffer; gzip: boolean }> {
  if (!COMPRESSIBLE_REMOTE_ASSET.test(file) || bytes.length < 1024 || !acceptsGzip(acceptEncoding)) return { body: bytes, gzip: false };
  let encoded = compressedAssets.get(file);
  if (!encoded) {
    encoded = gzipAsync(bytes, { level: 6 });
    compressedAssets.set(file, encoded);
    encoded.catch(() => compressedAssets.delete(file));
  }
  return { body: await encoded, gzip: true };
}
const REMOTE_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const REMOTE_MAX_ATTACHMENT_BASE64_CHARS = Math.ceil(REMOTE_MAX_ATTACHMENT_BYTES / 3) * 4;
/** Validate strict padded base64 in O(n) time and O(1) stack so multi-MB uploads never overflow V8's regex engine. */
export function isStrictBase64(value: string): boolean {
  if (!value.length || value.length % 4 !== 0) return false;
  let end = value.length;
  if (value.charCodeAt(end - 1) === 61) {
    end--;
    if (value.charCodeAt(end - 1) === 61) end--;
  }
  for (let i = 0; i < end; i++) {
    const code = value.charCodeAt(i);
    if (!((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 43 || code === 47)) {
      return false;
    }
  }
  return true;
}
function json(res: http.ServerResponse, status: number, body: unknown): void { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); }
async function checkRoute(force = false): Promise<void> {
  if (!serve || !listener || !enabled || (!ready && !routeRetry)) throw new Error('Remote access is unavailable.');
  if (!force && ready && Date.now() - routeVerifiedAt <= ROUTE_VERIFY_MAX_AGE_MS) return;
  const owner = serve;
  if (!verifying) verifying = owner.verify().then(() => {
    if (serve !== owner || !listener || !enabled || terminal) throw new Error('Remote access is unavailable.');
    // Recovery only verifies the retained route. It never republishes a route or a message.
    routeVerifiedAt = Date.now(); routeRetry = false; ready = true; error = null; canRefreshLink = false;
  }).catch(cause => {
    if (serve === owner && listener && enabled && !terminal) {
      routeVerifiedAt = 0; ready = false; error = (cause as Error).message;
      routeRetry = owner instanceof RelayRemote || cause instanceof TailscaleNotReady;
      // Route errors suspend admission. They do not revoke the user's saved browser grants.
      canRefreshLink = cause instanceof RemoteRouteConflict;
    }
    throw cause;
  }).finally(() => { verifying = null; });
  return verifying;
}
async function body(req: http.IncomingMessage, limit = 128_000): Promise<unknown> {
  if (req.headers['content-type'] !== 'application/json') throw new RequestError(415, 'json_required');
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const raw of req) { const chunk = Buffer.from(raw); bytes += chunk.length; if (bytes > limit) throw new RequestError(413, 'body_too_large'); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new RequestError(400, 'invalid_json'); }
}
async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-src 'self' blob:; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  if (!url || req.headers.host !== new URL(url).host || !enabled) throw new RequestError(503, 'remote_unavailable');
  const route = new URL(req.url ?? '/', url);
  if (route.origin !== url || route.search.length > 2048) throw new RequestError(400, 'invalid_route');
  if (serve instanceof RelayRemote && req.method === 'GET' && route.pathname === RELAY_HEALTH && !route.search) {
    if (!serve.matchesProbe(req.headers['x-onecode-relay-check'])) throw new RequestError(404, 'not_found');
    json(res, 200, { ready: true }); return;
  }
  if (!ready) throw new RequestError(503, 'remote_unavailable');
  if (req.method === 'GET' && /^\/preview\/[0-9a-f-]{36}$/.test(route.pathname)) {
    await checkRoute(); const row = previews.get(route.pathname.split('/').at(-1)!);
    if (!row || !auth.list().some(device => device.id === row.owner)) throw new RequestError(404, 'preview_expired');
    res.setHeader('Content-Security-Policy', `${ARTIFACT_DOCUMENT_CSP}; frame-ancestors ${url}`);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(row.document); return;
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && !route.search && /^\/video\/[0-9a-f-]{36}$/.test(route.pathname)) {
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' || req.headers.origin && req.headers.origin !== url)
      throw new RequestError(403, 'origin_refused');
    await checkRoute();
    const token = route.pathname.slice('/video/'.length), row = playbacks.get(token);
    const current = () => row?.streaming === true && playbacks.get(token) === row && row.expires > Date.now() &&
      auth.list().some(device => device.id === row.owner);
    if (!row || !current()) throw new RequestError(404, 'video_expired');
    const stream = await streamLocalVideo(token, req.headers.range ?? null, req.method === 'HEAD');
    if (!current() || res.destroyed) { stream.body?.destroy(); throw new RequestError(404, 'video_expired'); }
    row.expires = Date.now() + 5 * 60_000;
    res.writeHead(stream.status, stream.headers);
    if (stream.body) await pipeline(stream.body, res); else res.end();
    return;
  }
  if (route.pathname.startsWith('/api/')) {
    if (req.headers['x-onecode-remote'] !== '1' || (req.headers.origin !== undefined && req.headers.origin !== url) ||
        (req.method === 'POST' && req.headers.origin !== url)) throw new RequestError(403, 'origin_refused');
    // Only safe reads reuse a recent route proof. Explicit mutations still prove
    // route custody before admission, independently of the background watcher.
    await checkRoute(transport === 'tailscale' && req.method !== 'GET' && req.method !== 'HEAD');
    if (route.pathname === '/api/connect' && req.method === 'POST') {
      const connection = z.object({ key: z.string().min(1).max(128), name: z.string().trim().min(1).max(80) }).strict().parse(await body(req));
      await checkRoute(); json(res, 200, await auth.connect(connection.key, connection.name, transport !== 'tailscale')); return;
    }
    const token = /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const device = auth.authenticate(token); if (!device) throw new RequestError(401, 'connection_required');
    const browserRoute = /^\/api\/workbench\/([0-9a-z-]{8,64})$/.exec(route.pathname);
    if (browserRoute && (req.method === 'GET' || req.method === 'POST')) {
      const sessionId = browserRoute[1]!;
      if (!await getSession(sessionId)) throw new RequestError(404, 'not_found');
      if (!workbench) throw new RequestError(503, 'workbench_unavailable');
      if (req.method === 'GET') {
        const preview = await workbench.preview(sessionId);
        if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required');
        json(res, 200, preview); return;
      }
      const input = z.discriminatedUnion('action', [
        z.object({ action: z.literal('open'), url: z.string().max(8192).optional() }).strict(),
        z.object({ action: z.literal('new') }).strict(),
        z.object({ action: z.literal('select'), tabId: z.number().int().positive() }).strict(),
        z.object({ action: z.literal('close'), tabId: z.number().int().positive() }).strict(),
        z.object({ action: z.literal('history'), tabId: z.number().int().positive(),
          command: z.enum(['back', 'forward', 'reload', 'stop']) }).strict(),
        z.object({ action: z.literal('context'), tabId: z.number().int().positive() }).strict()
      ]).parse(await body(req));
      await checkRoute(); if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required');
      let result: WorkbenchBrowserState | WorkbenchBrowserContext;
      switch (input.action) {
        case 'open': result = await workbench.openAddress(sessionId, input.url); break;
        case 'new': result = await workbench.newTab(sessionId); break;
        case 'select': result = workbench.select(sessionId, input.tabId); break;
        case 'close': result = workbench.close(sessionId, input.tabId); break;
        case 'history': result = workbench.history(sessionId, input.tabId, input.command); break;
        case 'context': result = await workbench.context(sessionId, input.tabId); break;
      }
      if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required');
      json(res, 200, result); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/reply-image') {
      const request = z.object({ sessionId: z.string().uuid(), messageId: z.string().min(1).max(200),
        url: z.string().max(2100) }).strict().parse(await body(req));
      const image = await recordedReplyImage(request.sessionId, request.messageId, request.url);
      await checkRoute(); if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required');
      json(res, 200, { image }); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/file-links/resolve') {
      const request = z.object({ sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/), messageId: z.string().min(1).max(200),
        href: z.string().max(2100) }).strict().parse(await body(req));
      const recorded = await recordedProviderFileLink(request.sessionId, request.messageId, request.href);
      await checkRoute(); if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required');
      json(res, 200, { url: recorded.url }); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/provider-file') {
      const input = z.object({ sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/i), messageId: z.string().min(1).max(200),
        href: z.string().max(2100), downloadOnHost: z.boolean().optional() }).strict().parse(await body(req));
      const recorded = await recordedProviderFileLink(input.sessionId, input.messageId, input.href);
      const allowed = async () => !!auth.authenticate(token) &&
        (await recordedProviderFileLink(input.sessionId, input.messageId, input.href)).conversationId === recorded.conversationId;
      const result = await browserControl.execute('native_file_link', { messageId: input.messageId, href: input.href,
        preview: !input.downloadOnHost }, `session:${input.sessionId}`, recorded.conversationId, allowed);
      await checkRoute(); if (!await allowed()) throw new RequestError(401, 'connection_required');
      if (result.error) {
        const reason = /^NATIVE_LINK_PREVIEW_TOO_LARGE/.test(result.error) ? 'too_large'
          : /^NATIVE_LINK_NOT_OPEN/.test(result.error) ? 'chat_closed' : 'unavailable';
        json(res, 200, { reason }); return;
      }
      if (input.downloadOnHost) { json(res, 200, { clicked: true }); return; }
      const file = z.object({ name: z.string().min(1).max(255).regex(/^[^/\\\u0000-\u001f\u007f]+$/u),
        mimeType: z.string().max(100).regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i),
        data: z.string().max(1_200_000).regex(/^[A-Za-z0-9+/]*={0,2}$/) }).strict().parse(result.value);
      json(res, 200, { file }); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/workspace-document') {
      const { sessionId, messageId, href } = z.object({ sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/i),
        messageId: z.string().min(1).max(512), href: z.string().max(2100) }).strict().parse(await body(req));
      const document = await readWorkspaceDocument(sessionId, messageId, href)
        .catch(() => { throw new RequestError(404, 'workspace_document_unavailable'); });
      await checkRoute(); if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required');
      if (!effectiveCapabilities(getConfig()).read) throw new RequestError(403, 'read_not_allowed');
      json(res, 200, document); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/workspace-deliverables') {
      const { sessionId, messageId } = z.object({ sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/i),
        messageId: z.string().min(1).max(512) }).strict().parse(await body(req));
      const files = await listWorkspaceDeliverables(sessionId, messageId)
        .catch(() => { throw new RequestError(404, 'workspace_deliverables_unavailable'); });
      await checkRoute(); if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required');
      if (!effectiveCapabilities(getConfig()).read) throw new RequestError(403, 'read_not_allowed');
      json(res, 200, files); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/workspace-archive') {
      const { sessionId, messageId, href } = z.object({ sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/i),
        messageId: z.string().min(1).max(512), href: z.string().max(2100) }).strict().parse(await body(req));
      const file = await readWorkspaceArchive(sessionId, messageId, href)
        .catch(() => { throw new RequestError(404, 'workspace_archive_unavailable'); });
      await checkRoute(); if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required');
      if (!effectiveCapabilities(getConfig()).read) throw new RequestError(403, 'read_not_allowed');
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': file.buffer.length,
        'Content-Disposition': 'attachment' });
      res.end(file.buffer); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/tool-edit-review') {
      const { sessionId, callId, changeIndex } = z.object({ sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/i),
        callId: z.string().uuid(), changeIndex: z.number().int().min(0).max(63) }).strict().parse(await body(req));
      if (!effectiveCapabilities(getConfig()).read) throw new RequestError(403, 'read_not_allowed');
      const review = await readToolEditReview(sessionId, callId, changeIndex);
      await checkRoute(); if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required');
      if (!effectiveCapabilities(getConfig()).read) throw new RequestError(403, 'read_not_allowed');
      json(res, 200, review); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/turn-changes') {
      const { sessionId, turnId } = z.object({ sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/i),
        turnId: z.string().min(1).max(512) }).strict().parse(await body(req));
      const changes = await readTurnChanges(sessionId, turnId)
        .catch(() => { throw new RequestError(404, 'turn_changes_unavailable'); });
      await checkRoute(); if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required');
      json(res, 200, changes); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/video/prepare') {
      const sessionId = z.string().regex(/^[0-9a-z-]{8,64}$/);
      const request = z.union([
        z.object({ sessionId, messageId: z.string().min(1).max(512), assetId: z.string().min(1).max(512) }).strict(),
        z.object({ sessionId, presentationId: z.string().uuid() }).strict()
      ]).parse(await body(req));
      for (const [key, row] of playbacks) if (row.expires < Date.now()) { playbacks.delete(key); await releaseNativeVideoPlayback(row.sessionId, key).catch(() => undefined); }
      if (playbacks.size >= 16) throw new RequestError(429, 'too_many_video_transfers');
      const playback = 'presentationId' in request ? await preparePresentedVideoPlayback(request.sessionId, request.presentationId)
        : await prepareNativeVideoPlayback(request.sessionId, request.messageId, request.assetId);
      try { await checkRoute(); if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required'); }
      catch (error) { await releaseNativeVideoPlayback(request.sessionId, playback.token); throw error; }
      playbacks.set(playback.token, { owner: device.id, sessionId: request.sessionId, expires: Date.now() + 5 * 60_000, streaming: playback.streaming });
      json(res, 200, playback); return;
    }
    if (req.method === 'POST' && ['/api/video/chunk', '/api/video/release'].includes(route.pathname)) {
      const request = z.object({ token: z.string().uuid(), offset: z.number().int().nonnegative().optional() }).strict().parse(await body(req));
      const row = playbacks.get(request.token);
      if (!row || row.owner !== device.id || row.expires < Date.now()) throw new RequestError(404, 'video_expired');
      if (route.pathname.endsWith('/release')) { playbacks.delete(request.token); json(res, 200, await releaseNativeVideoPlayback(row.sessionId, request.token)); return; }
      if (request.offset === undefined) throw new RequestError(400, 'offset_required');
      const chunk = await readNativeVideoPlaybackChunk(row.sessionId, request.token, request.offset); row.expires = Date.now() + 5 * 60_000; json(res, 200, chunk); return;
    }
    if (req.method === 'GET' && route.pathname === '/api/skills') {
      json(res, 200, (await listManagedSkills()).map(({ id, name, description }) => ({ id, name, description }))); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/attachments') {
      const file = z.object({
        name: z.string().min(1).max(255).regex(/^[^\\/\x00-\x1f]+$/),
        data: z.string().min(4).max(REMOTE_MAX_ATTACHMENT_BASE64_CHARS).refine(isStrictBase64)
      }).strict().parse(await body(req, REMOTE_MAX_ATTACHMENT_BASE64_CHARS + 1024 * 1024));
      const bytes = Buffer.from(file.data, 'base64'); if (!bytes.length || bytes.length > REMOTE_MAX_ATTACHMENT_BYTES) throw new RequestError(413, 'attachment_too_large');
      await checkRoute(); if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required');
      const retained = new Set((await listInputs()).filter(row => !['sent', 'failed', 'cancelled'].includes(row.state)).flatMap(row => row.attachments?.map(file => file.id) ?? []));
      json(res, 200, await stageInputAttachment({ name: file.name, bytes }, retained)); return;
    }
    if (req.method === 'GET' && /^\/api\/attachments\/[0-9a-f-]{36}\/preview$/.test(route.pathname)) {
      const id = z.string().uuid().parse(route.pathname.split('/')[3]);
      json(res, 200, await previewInputAttachment(id)); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/previews') {
      const request = z.object({ sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/), artifactId: z.string().uuid(), revision: z.number().int().min(1), document: z.string().min(1).max(4 * 1024 * 1024) }).strict().parse(await body(req, 8 * 1024 * 1024));
      if (!await readArtifact(request.sessionId, request.artifactId, request.revision)) throw new RequestError(404, 'not_found');
      await checkRoute(); if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required');
      const id = previews.create(request.document, device.id); json(res, 200, { id, url: `/preview/${id}` }); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/previews/release') {
      const request = z.object({ id: z.string().uuid() }).strict().parse(await body(req)); previews.release(request.id, device.id); json(res, 200, true); return;
    }
    if (req.method === 'GET' && /^\/api\/sessions\/[0-9a-z-]{8,64}\/artifacts\/[0-9a-f-]{36}$/.test(route.pathname)) {
      const segments = route.pathname.split('/'), sessionId = segments[3]!, artifactId = z.string().uuid().parse(segments[5]);
      const revision = route.searchParams.has('revision') ? z.coerce.number().int().min(1).parse(route.searchParams.get('revision')) : undefined;
      const snapshot = await readArtifact(sessionId, artifactId, revision);
      json(res, 200, snapshot); return;
    }
    if (req.method === 'GET' && /^\/api\/sessions\/[0-9a-z-]{8,64}\/images\/[a-f0-9]{32}\.(?:png|jpg|bin)$/.test(route.pathname)) {
      const segments = route.pathname.split('/'), sessionId = segments[3]!, id = segments[5]!;
      if (!await getSession(sessionId)) throw new RequestError(404, 'not_found');
      // A file's existence is insufficient: only a recorded image reference may be served.
      const refs = (await readEvents(sessionId)).flatMap(event => event.kind === 'native_image' || event.kind === 'native_video' ? event.asset ? [event.asset] : []
        : event.kind === 'user_message' ? event.assets ?? []
        : event.kind === 'progress' ? event.presentation?.asset ? [event.presentation.asset] : []
        : event.kind === 'tool_call' ? event.call.assets ?? [] : []);
      const ref = refs.find(asset => asset.id === id && ['image/png', 'image/jpeg', 'image/webp'].includes(asset.mimeType));
      const bytes = ref ? await readAsset(sessionId, id, 8 * 1024 * 1024) : null;
      json(res, 200, bytes && ref ? `data:${ref.mimeType};base64,${bytes.toString('base64')}` : null); return;
    }
    if (req.method === 'GET' && /^\/api\/operations\/[0-9a-f-]{36}$/.test(route.pathname)) {
      json(res, 200, await operations.get(route.pathname.split('/').at(-1)!, device.id)); return;
    }
    if (req.method === 'GET' && /^\/api\/inputs\/[0-9a-f-]{36}$/.test(route.pathname)) {
      const input = (await listInputs()).find(row => row.id === route.pathname.split('/').at(-1));
      json(res, 200, input ? projectInput(input, true) : null); return;
    }
    if (req.method === 'GET' && route.pathname === '/api/schedules') { json(res, 200, await chatScheduler.list()); return; }
    if (req.method === 'GET' && route.pathname === '/api/bootstrap') {
      const view: RemoteBootstrap = { host: os.hostname(), version: APP_VERSION,
        projects: (await listProjects()).filter(project => !project.ungrouped).map(({ id, name, color }) => ({ id, name, ...(color ? { color } : {}) })),
        providers: CHAT_PROVIDERS.filter(id => (id !== 'ollama' || getConfig().ui.ollama?.enabled) && (id !== 'strata' || getConfig().ui.strata?.enabled) && (id !== 'openai-compatible' || getConfig().ui.openAICompatible)).map(id => ({ id, label: chatProviderLabel(id), models: getChatModels(id) })), ...remotePreferences() };
      json(res, 200, view); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/actions') {
      const request = remoteActionSchema.parse(await body(req, 2 * 1024 * 1024));
      await checkRoute(); if (!auth.authenticate(token)) throw new RequestError(401, 'connection_required');
      const result = await operations.run(request.id, device.id, request, async () => {
        if (!enabled || !ready || !auth.authenticate(token)) throw new RequestError(401, 'connection_required');
        return remoteAction(request);
      });
      if (!enabled || !ready || !auth.authenticate(token)) throw new RequestError(401, 'connection_required');
      json(res, 200, result); return;
    }
    if (req.method === 'POST' && route.pathname === '/api/disconnect') { await body(req); await auth.revoke(device.id); await retirePlaybacks(device.id); json(res, 200, { disconnected: true }); return; }
    if (req.method === 'GET' && (/^\/api\/sessions(?:\/[0-9a-z-]{8,64}(?:\/events)?)?$/.test(route.pathname) || route.pathname === '/api/inputs')) {
      const view = await remoteRead(route.pathname.replace('/api/', '/v1/'), route.searchParams); json(res, 200, view); return;
    }
    throw new RequestError(404, 'not_found');
  }
  if (req.method !== 'GET' || route.search || !/^\/(?:index\.html|assets\/[a-zA-Z0-9_.-]+)?$/.test(route.pathname)) throw new RequestError(404, 'not_found');
  const file = path.join(assetRoot, route.pathname === '/' ? 'index.html' : route.pathname.slice(1));
  const bytes = await fs.readFile(file).catch(() => { throw new RequestError(404, 'not_found'); }); const ext = path.extname(file);
  const encoded = await remoteStaticBody(file, bytes, req.headers['accept-encoding']);
  res.setHeader('Cache-Control', remoteStaticCacheControl(route.pathname));
  if (encoded.gzip) { res.setHeader('Content-Encoding', 'gzip'); res.setHeader('Vary', 'Accept-Encoding'); }
  res.writeHead(200, { 'Content-Type': ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2' } as Record<string, string>)[ext] ?? 'application/octet-stream' }); res.end(encoded.body);
}
async function start(refreshLink = false): Promise<void> {
  if (terminal || listener) return;
  // A missing production bundle must not publish an empty or development service.
  await fs.access(path.join(assetRoot, 'index.html'));
  const secretSlot = transport === 'tailscale' ? 'remoteAccessKey' : 'remoteRelayAuthority';
  let rootKey = await getSecret(secretSlot);
  if (!rootKey) { rootKey = randomBytes(32).toString('base64url'); await setSecret(secretSlot, rootKey); }
  if (transport === 'tailscale') { accessKey = rootKey; await auth.activate(accessKey); }
  const server = http.createServer((req, res) => {
    void handle(req, res).catch(cause => {
      if (res.headersSent) { res.destroy(); return; }
      json(res, cause instanceof RequestError ? cause.status : cause instanceof PairingRefused ? 401 : cause instanceof z.ZodError ? 400 : 409,
        { error: cause instanceof RequestError ? cause.code : cause instanceof PairingRefused ? cause.message : cause instanceof z.ZodError ? 'Invalid remote request' :
          transport !== 'tailscale' ? 'The remote request was refused. Open Settings → Remote on the host to check access.' : (cause as Error).message });
    });
  });
  server.headersTimeout = 15_000; server.requestTimeout = 120_000; server.maxHeadersCount = 40;
  server.on('checkContinue', (_req, res) => json(res, 417, { error: 'expect_not_supported' }));
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  listener = server; serve = transport === 'tailscale' ? new PrivateServe() : new RelayRemote(transport);
  try {
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Remote listener did not start.');
    const proxy = `http://127.0.0.1:${address.port}`;
    url = await (refreshLink && serve instanceof PrivateServe ? serve.refresh(proxy) : serve.start(proxy));
    error = null; canRefreshLink = false;
    if (serve instanceof RelayRemote) {
      await auth.activate(createHmac('sha256', rootKey).update(url).digest('base64url'));
      routeRetry = true;
      await checkRoute(true).catch(() => undefined);
    } else {
      routeVerifiedAt = Date.now(); ready = true;
    }
    watcher = setInterval(() => { void checkRoute(true).catch(() => undefined); }, ROUTE_VERIFY_INTERVAL_MS); watcher.unref();
  } catch (cause) {
    if (serve instanceof RelayRemote) { await serve.stop(); serve = null; }
    await closeListener(); throw cause;
  }
}
async function closeListener(): Promise<void> {
  auth.cancelPairing();
  await retirePlaybacks();
  routeVerifiedAt = 0; ready = false; routeRetry = false; previews.clear(); accessKey = null; if (watcher) clearInterval(watcher); watcher = null;
  const server = listener; listener = null;
  if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  url = null;
}
/** The remote-only link is deliberately exposed only through trusted desktop IPC. */
export function remoteStatus(): RemoteStatus {
  const address = transport !== 'tailscale' ? url : url && accessKey ? `${url}/#${accessKey}` : null;
  return { enabled, ready, url: ready ? address : null, error, devices: auth.list(), transport,
    ...(enabled && !ready && canRefreshLink ? { canRefreshLink: true } : {}), ...(setup ? { setup } : {}) };
}
export function issueRemotePairingLink(): string {
  if (transport === 'tailscale' || !enabled || !ready || !url || terminal) throw new Error('Connect Remote before pairing a browser.');
  return `${url}/#pair=${auth.issuePairingKey()}`;
}
export async function revokeRemoteDevice(id: string): Promise<void> { const owner = z.string().uuid().parse(id); await auth.revoke(owner); await retirePlaybacks(owner); }
export function setRemoteEnabled(value: boolean, savedTransport?: RemoteTransport): Promise<RemoteStatus> {
  const operation = lifecycle.then(async () => {
    clearTimeout(setupRetry); setupRetry = undefined; setup = undefined;
    if (savedTransport) transport = savedTransport;
    enabled = value && !terminal; await writeDurableNow('remote-settings', { enabled, transport });
    if (enabled) {
      try {
        if (listener && serve instanceof RelayRemote) await checkRoute(true).catch(() => undefined);
        else { if (listener && !ready) await closeListener(); await start(); }
      }
      catch (cause) {
        error = (cause as Error).message;
        canRefreshLink = cause instanceof RemoteRouteConflict;
        if (cause instanceof TailscaleSetupRequired || cause instanceof TailscaleNotReady) {
          if (cause instanceof TailscaleSetupRequired) { setup = cause.setup; void requestTailscaleSetup(cause.setup); }
          setupRetry = setTimeout(() => { if (enabled && !terminal) void setRemoteEnabled(true).catch(() => undefined); }, 5_000); setupRetry.unref();
        }
      }
    }
    else { await closeListener(); await auth.clear(); canRefreshLink = false; try { await serve?.stop(); error = null; } catch (cause) { error = (cause as Error).message; } serve = null; }
    return remoteStatus();
  });
  lifecycle = operation.then(() => undefined, () => undefined); return operation;
}
export function setRemoteTransport(value: RemoteTransport): Promise<RemoteStatus> {
  const operation = lifecycle.then(async () => {
    if (enabled || terminal) throw new Error('Turn off Remote before changing its connection method.');
    await writeDurableNow('remote-settings', { enabled: false, transport: value });
    transport = value; error = null;
    return remoteStatus();
  });
  lifecycle = operation.then(() => undefined, () => undefined); return operation;
}
/** Only trusted desktop UI can intentionally replace a conflicted bookmark address. */
export function refreshRemoteLink(): Promise<RemoteStatus> {
  const operation = lifecycle.then(async () => {
    if (terminal || !enabled || ready || !canRefreshLink) return remoteStatus();
    clearTimeout(setupRetry); setupRetry = undefined; setup = undefined;
    await closeListener(); await auth.clear();
    try { await start(true); }
    catch (cause) { error = (cause as Error).message; canRefreshLink = cause instanceof RemoteRouteConflict; }
    return remoteStatus();
  });
  lifecycle = operation.then(() => undefined, () => undefined); return operation;
}
export async function restoreRemote(): Promise<void> {
  const saved = await readDurable<{ enabled: boolean; transport?: RemoteTransport }>('remote-settings');
  if (!saved) { if (!enabled && getConfig().tunnel.kind === 'srv-us') transport = 'srv-us'; return; }
  const savedTransport = saved.transport === 'onecode' || saved.transport === 'srv-us' ? saved.transport : 'tailscale';
  if (saved.enabled === true) await setRemoteEnabled(true, savedTransport);
  else await setRemoteTransport(savedTransport);
}
export async function shutdownRemote(): Promise<void> { terminal = true; clearTimeout(setupRetry); setup = undefined; await lifecycle; await closeListener(); try { await serve?.stop(); } catch { /* no unowned route removal */ } serve = null; }
