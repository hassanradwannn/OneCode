import { useEffect, useRef, useState } from 'react';
import { isProviderImportedArtifact, type ArtifactSnapshot } from '../shared/artifact.js';
import type { ControlApiEvent } from '../shared/control-api.js';
import { createBufferedArtifactPreview } from '../renderer/buffered-artifact-preview.js';
import { mutatePreviewLayout } from '../renderer/preview-layout.js';
import { request } from './api.js';
import type { NativeVideoPlayback, NativeVideoPlaybackChunk } from '../shared/native-media.js';
import { Icon } from './composer-controls.js';

function InlineVideo({ sessionId, event, poster }: { sessionId: string; event: ControlApiEvent; poster: string }) {
  const [source, setSource] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const lease = useRef({ retired: false, objectUrl: '', streamToken: '' });
  useEffect(() => {
    const current = { retired: false, objectUrl: '', streamToken: '' }; lease.current = current;
    setSource(''); setBusy(false); setError('');
    return () => {
      current.retired = true;
      if (current.objectUrl) URL.revokeObjectURL(current.objectUrl);
      if (current.streamToken) void request('video/release', { token: current.streamToken }).catch(() => undefined);
    };
  }, [sessionId, event.messageId, event.providerAssetId, event.presentation?.id]);
  const play = async () => {
    const current = lease.current; if (busy || current.retired) return; setBusy(true); setError(''); let token = '';
    try {
      const value = await request<NativeVideoPlayback>('video/prepare', event.presentation?.kind === 'video'
        ? { sessionId, presentationId: event.presentation.id }
        : { sessionId, messageId: event.messageId, assetId: event.providerAssetId }); token = value.token;
      if (current.retired) return;
      if (value.streaming) {
        current.streamToken = token;
        setSource(`/video/${token}`);
        token = '';
        return;
      }
      if (value.bytes > 128 * 1024 * 1024) throw new Error('This video is too large for an inline remote preview.');
      const parts: ArrayBuffer[] = []; let offset = 0;
      while (offset < value.bytes && !current.retired) {
        const chunk = await request<NativeVideoPlaybackChunk>('video/chunk', { token, offset });
        if (chunk.offset !== offset || chunk.totalBytes !== value.bytes || chunk.nextOffset <= offset || chunk.nextOffset > value.bytes) throw new Error('Invalid video transfer');
        const decoded = atob(chunk.data), bytes = new Uint8Array(new ArrayBuffer(decoded.length));
        for (let index = 0; index < bytes.length; index++) bytes[index] = decoded.charCodeAt(index);
        if (bytes.length !== chunk.nextOffset - offset) throw new Error('Incomplete video transfer');
        parts.push(bytes.buffer); offset = chunk.nextOffset;
      }
      if (current.retired) return;
      if (offset !== value.bytes) throw new Error('Incomplete video transfer');
      current.objectUrl = URL.createObjectURL(new Blob(parts, { type: value.mimeType })); setSource(current.objectUrl);
    } catch (error) { if (!current.retired) setError((error as Error).message); }
    finally { if (token) void request('video/release', { token }).catch(() => undefined); if (!current.retired) setBusy(false); }
  };
  const playbackError = () => {
    const current = lease.current;
    if (current.streamToken) void request('video/release', { token: current.streamToken }).catch(() => undefined);
    current.streamToken = '';
    if (current.objectUrl) URL.revokeObjectURL(current.objectUrl);
    current.objectUrl = '';
    setSource(''); setError('Could not play the video.');
  };
  return <div className="inline-video">{source ? <video src={source} poster={poster || undefined} controls autoPlay preload="metadata" onError={playbackError} /> : <>{poster ? <img src={poster} alt="Generated video" /> : <strong>{event.presentation?.title ?? 'Generated video'}</strong>}<button type="button" disabled={busy} onClick={() => { void play(); }}>{busy ? 'Loading video…' : 'Play video'}</button></>}{error && <p role="alert">{error}</p>}</div>;
}

export function RichPresentation({ event, sessionId, ended = false, openRequestId = null }: { event: ControlApiEvent; sessionId: string; ended?: boolean; openRequestId?: string | null }) {
  const presentation = event.presentation;
  const [image, setImage] = useState(''), [error, setError] = useState(''), [expanded, setExpanded] = useState(false);
  const [chrome, setChrome] = useState<'loading' | 'imported' | 'full'>('loading');
  const row = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const previewControls = useRef<HTMLSpanElement>(null);
  const buffer = useRef<ReturnType<typeof createBufferedArtifactPreview> | null>(null);
  const asset = presentation?.asset ?? event.asset;
  const generating = presentation?.status === 'generating' || event.providerStatus === 'in_progress';
  useEffect(() => {
    if (openRequestId && presentation?.openId === openRequestId) setExpanded(true);
  }, [openRequestId, presentation?.openId]);
  useEffect(() => {
    let alive = true;
    setImage(''); setError('');
    if (asset && presentation?.kind !== 'video' && !generating) void request<string | null>(`sessions/${sessionId}/images/${encodeURIComponent(asset.id)}`)
      .then(value => { if (alive) { if (value) setImage(value); else setError('Image preview unavailable'); } }).catch(error => alive && setError(error.message));
    return () => { alive = false; };
  }, [sessionId, asset?.id, generating, presentation?.kind]);
  useEffect(() => {
    if (!presentation?.artifactId || generating || !stage.current) return;
    setError('');
    setChrome('loading');
    row.current?.style.removeProperty('--artifact-native-width');
    const parent = stage.current;
    const owner = createBufferedArtifactPreview(parent, change => mutatePreviewLayout(parent, change));
    buffer.current = owner;
    return () => { owner.destroy(); if (buffer.current === owner) buffer.current = null; };
  }, [sessionId, presentation?.artifactId, generating]);
  useEffect(() => {
    if (!presentation?.artifactId || generating || !buffer.current) return;
    setError('');
    let alive = true;
    const owner = buffer.current;
    const artifactId = presentation.artifactId;
    void request<ArtifactSnapshot | null>(`sessions/${sessionId}/artifacts/${artifactId}?revision=${presentation.revision ?? 1}`).then(snapshot => {
      if (!alive) return;
      if (!snapshot || snapshot.artifact.id !== artifactId || presentation.revision !== undefined && snapshot.revision.revision !== presentation.revision) { setError('Artifact preview unavailable'); return; }
      const imported = isProviderImportedArtifact(snapshot.artifact.origin);
      owner.show({ controls: previewControls.current ?? undefined, viewportControls: !imported, files: snapshot.revision.files, kind: snapshot.artifact.kind, entrypoint: snapshot.artifact.entrypoint, origin: snapshot.artifact.origin,
        onCommit: () => { if (alive) setChrome(imported ? 'imported' : 'full'); },
        onFailure: () => { if (alive) setError('Artifact preview unavailable'); },
        onSize: size => { if (buffer.current === owner) row.current?.style.setProperty('--artifact-native-width', `${size.width + (imported ? 0 : 2)}px`); },
        createDocument: document => request<{ id: string; url: string }>('previews', { sessionId, artifactId, revision: snapshot.revision.revision, document }),
        releaseDocument: id => { void request('previews/release', { id }).catch(() => undefined); } });
    }).catch(error => alive && setError(error.message));
    return () => { alive = false; owner.cancelPending(); };
  }, [sessionId, presentation?.artifactId, presentation?.revision, generating]);
  if (generating) return <div className={`generation-placeholder ${ended ? 'is-interrupted' : ''}`} role="status" aria-busy={!ended} aria-label={ended ? 'Generation interrupted' : 'Generating'} title={ended ? 'Generation interrupted' : 'Generating'} />;
  if (presentation?.status === 'failed') return <p role="status">Generation failed</p>;
  const expandButton = <button type="button" className={chrome === 'imported' ? 'rich-import-expand' : undefined} aria-label={expanded ? 'Collapse preview' : 'Expand preview'} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}><Icon name={expanded ? 'collapse' : 'expand'} /></button>;
  return <section ref={row} className={`rich-presentation ${expanded ? 'is-expanded' : ''} ${chrome === 'imported' ? 'is-imported' : ''}`}>
    {presentation?.artifactId && <><header hidden={chrome !== 'full'}><strong>{presentation.title}</strong><span className="rich-preview-actions"><span ref={previewControls} />{chrome !== 'imported' && expandButton}</span></header>{chrome === 'imported' && expandButton}</>}
    {event.kind === 'native_video' || presentation?.kind === 'video' ? <InlineVideo sessionId={sessionId} event={event} poster={image} /> : image && <img src={image} alt={presentation?.title ?? 'Generated image'} />}
    {event.kind === 'native_image' && !asset && <p role="status">Image preview unavailable</p>}
    {presentation?.artifactId && <div className="rich-artifact" ref={stage} />}
    {error && <p role="alert">{error}</p>}
  </section>;
}
