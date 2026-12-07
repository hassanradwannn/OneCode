import { protocol } from 'electron';
import { Readable } from 'node:stream';
import { ARTIFACT_DOCUMENT_CSP, desktopPreviews } from './preview-documents.js';
import { streamLocalVideo } from '../native-media.js';
export function registerArtifactPreviewScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'onecode-artifact', privileges: { standard: true, secure: true } },
    { scheme: 'onecode-video', privileges: { standard: true, secure: true, stream: true } }
  ]);
}
export function installArtifactPreviewProtocol(): void {
  protocol.handle('onecode-artifact', request => {
    const url = new URL(request.url);
    const row = request.method === 'GET' && url.hostname === 'preview' && !url.search && /^\/[0-9a-f-]{36}$/.test(url.pathname)
      ? desktopPreviews.get(url.pathname.slice(1)) : null;
    return new Response(row?.document ?? 'Preview expired', { status: row ? 200 : 404,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': ARTIFACT_DOCUMENT_CSP } });
  });
  protocol.handle('onecode-video', async request => {
    const url = new URL(request.url);
    if (!['GET', 'HEAD'].includes(request.method) || url.host !== 'playback' || url.search || !/^\/[0-9a-f-]{36}$/.test(url.pathname))
      return new Response(null, { status: 404 });
    try {
      const { body, status, headers } = await streamLocalVideo(url.pathname.slice(1), request.headers.get('range'), request.method === 'HEAD', request.signal);
      return new Response(body ? Readable.toWeb(body) as ReadableStream<Uint8Array> : null, { status, headers });
    } catch { return new Response(null, { status: 404 }); }
  });
}
