import path from 'node:path';
import { promises as fs } from 'node:fs';
import { app } from 'electron';

interface ActiveApplicationLayer { root: string; appAsar: string; version: string; runtime: string }

/** Mutable application resources follow the sidecar selected by the immutable bootstrap. */
export function activeApplicationLayer(): ActiveApplicationLayer | null {
  const value = (globalThis as typeof globalThis & { __onecodeApplicationLayer?: ActiveApplicationLayer }).__onecodeApplicationLayer;
  return value?.root && value?.appAsar ? value : null;
}

export function packagedApplicationResources(): string {
  return activeApplicationLayer()?.root ?? process.resourcesPath;
}

/** The executable application archive/root. Electron's own app.getAppPath() remains the immutable
 * complete base, so code that needs renderer/preload bytes must explicitly follow the
 * verified sidecar selected by bootstrap. */
export function packagedApplicationAppPath(): string {
  return activeApplicationLayer()?.appAsar ?? app.getAppPath();
}

export function applicationLayerDirectory(userData: string, platform = process.platform): string {
  return path.join(userData, platform === 'darwin' ? 'macos-application-layers' : 'application-layers');
}

export function packagedApplicationResource(...segments: string[]): string {
  return path.join(packagedApplicationResources(), ...segments);
}

/** A sidecar is trusted only after its first renderer reaches ready-to-show. Clearing this marker
 * makes the selection durable; if the process dies earlier the immutable bootstrap rolls back on
 * the next start instead of boot-looping the hotfix. */
export async function confirmActiveApplicationLayer(): Promise<void> {
  if (!activeApplicationLayer()) return;
  const layers = applicationLayerDirectory(app.getPath('userData'));
  await fs.rm(path.join(layers, 'launching.json'), { force: true });
  await fs.rm(path.join(layers, 'rollback.json'), { force: true });
}
