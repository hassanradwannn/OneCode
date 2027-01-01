/**
 * Whether a newer OneCode has been published, and the file that becomes it.
 *
 * This is the whole updater: one pass, run at startup and repeated on a slow timer, that asks
 * GitHub for the latest release, stages the artifact this installation can actually apply, and
 * hands that file to the platform's installer after an explicit, version-bound install request.
 * Windows uses electron-updater's blockmap downloader; this owner still verifies the release
 * SHA-256, selects the installed target, waits for canonical work and owns the final handoff.
 *
 * Three rules shape everything here:
 *
 * - **Nothing may wedge startup.** Every failure ends as `stage: 'failed'` plus a log line. The
 *   app is fully usable at the old version, which is why no caller ever awaits this.
 * - **One pass at a time.** Checking and downloading are one operation, deduplicated by one
 *   promise, so a second call while a download is running joins it rather than starting a
 *   second download of the same file. That is what makes the repeat timer free: a pass that
 *   finds the release it already staged stops at the release call.
 * - **The user says when.** Only an explicit install request may start the existing quit
 *   sequence after work finishes. Ordinary Quit never installs a downloaded update.
 * - **A staged artifact outlives the process that fetched it.** It is kept under the version it
 *   belongs to, so the next start recognises the file it already has and reverifies it rather
 *   than spending another hundred megabytes on the same installer.
 *
 * **What updates itself, and what does not.** Windows, and Linux installed as an AppImage. A
 * Linux `.deb` full packages remain owned by the system package manager. A compatible DEB
 * application capsule uses an explicitly activated user-space layer; native/full upgrades
 * offer the package download. macOS applies publisher-signed application layers inside the
 * user's profile. A native macOS runtime replacement uses the system's normal DMG install path.
 *
 * What this module does **not** own: the version of the browser extension. The bridge already
 * learns that from the authenticated `x-extension-version` header of a paired extension, and
 * `bridgeStatus()` reports it. A second source for the same fact would be a second thing to be
 * wrong.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { receiveUpdateArtifact } from './update-artifact.js';
import { pipeline } from 'node:stream/promises';
import { app } from 'electron';
import { logInfo, logWarn } from './logger.js';
import { APP_VERSION } from './version.js';
import { isNewer, type UpdateStatus } from '../shared/types.js';
import { downloadWindowsUpdate } from './update-download.js';
import { currentWindowsInstallTarget } from './update-registration.js';
import { updateBusyReasons, type UpdateBusyReason } from './update-install.js';
import { startWindowsUpdate } from './update-bootstrap.js';
import { compatibleHotfix, readHotfixManifest, stageHotfix } from './update-hotfix.js';
import { inspectLocalBetaUpdate, localBetaUpdateConfig, startLocalBetaUpdate, verifyLocalBetaUpdate, type LocalBetaUpdateConfig } from './beta-update.js';
import { baseRelease, type LinuxBaseRelease } from '../../resources/updater/hotfix-contract.cjs';
import { activateLinuxHotfix, stageLinuxHotfix, stageMacHotfix } from './linux-hotfix.js';
import { startLinuxUpdate, linuxUpdateFailure, verifyLinuxSuccessor } from './update-linux.js';
import { currentAppImageIdentity, installationKind, type AppImageIdentity } from './installation.js';
import { explicitBrowserUserData } from './browser.js';
import { launchBridgePorts } from './bridge-ports.js';
import { BUILD_CHANNEL } from '../shared/build-channel.js';
import { activeApplicationLayer } from './application-resources.js';
import { retireUpdateStorage } from './update-retention.js';

// Explicitly authorized OneCode publisher only. Never use the original project's feed.
const UPDATES_ENABLED = true;
const LOCAL_BETA_UPDATE = localBetaUpdateConfig();
const REPO = 'hassanradwannn/OneCode';
const LATEST_RELEASE_API = `https://api.github.com/repos/${REPO}/releases/latest`;
let selectedReleaseTag = '';
const releaseTagFor = (version: string) => selectedReleaseTag && releaseVersion(selectedReleaseTag) === version
  ? selectedReleaseTag : BUILD_CHANNEL === 'beta' ? `beta-v${version}` : `v${version}`;

const CHECK_TIMEOUT_MS = 15_000;
/**
 * A download is given up when nothing has arrived for this long, never for taking long overall.
 * A fixed ten-minute limit meant a connection slower than about 1.5 Mbit/s could not finish the
 * installer at all: each pass deleted the partial file and began the same download again.
 */
const DOWNLOAD_STALL_MS = 60_000;
/**
 * A failed check is asked again after these waits, then left to the regular recheck. The app
 * starts at login, often before the network is up, and one failed request used to leave "update
 * check failed" standing for six hours.
 */
const RETRY_AFTER_FAILURE_MS = [60_000, 5 * 60_000, 30 * 60_000];
/**
 * How often the check repeats while the app is open.
 *
 * This app lives in the tray and is routinely left running for days, so "once per start" was in
 * practice "never" for exactly the installations nobody is about to restart to collect a fix.
 * Six hours is slow enough to be invisible, and costs one request whenever there is nothing new.
 */
const RECHECK_MS = 6 * 60 * 60_000;
/** Opening Settings asks again when the last answer is older than this. */
export const STALE_CHECK_MS = 10 * 60_000;

/**
 * The artifact this exact installation can apply to itself, or null for one that cannot.
 *
 * macOS and DEB use compatible application capsules. When an installation needs a new complete
 * base outside the internal updater, `latest` with an `idle` stage supplies its download link.
 *
 * `APPIMAGE` identifies the portable file to replace. Its absence does not prove a DEB:
 * the immutable bootstrap separately verifies dpkg ownership and isolates directory builds.
 *
 * An unpackaged run — `electron-vite dev`, or a maintainer's working tree — is not an
 * installation. Its version is whatever the source says, so it reads as out of date the moment a
 * release ships, and staging for it would let quitting a dev session silently run an installer
 * over the real per-user install. It is told what is published and replaces nothing.
 */
export function stagedArtifact(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  appImage: string | undefined = process.env.APPIMAGE,
  packaged: boolean = app.isPackaged
): { name: string; kind: 'installer' | 'appimage'; target: string } | null {
  if (!packaged) return null;
  if (arch !== 'x64' && arch !== 'arm64') return null;
  if (platform === 'win32') return { name: `${BUILD_CHANNEL === 'beta' ? 'OneCode-Beta' : 'OneCode'}-Setup-${arch}.exe`, kind: 'installer', target: '' };
  if (platform === 'linux' && installationKind(platform, packaged, appImage) === 'appimage') {
    const identity = currentAppImageIdentity();
    if (identity) return { name: `${BUILD_CHANNEL === 'beta' ? 'OneCode-Beta-Linux' : 'OneCode-Linux'}-${arch}.AppImage`, kind: 'appimage', target: identity.target };
  }
  return null;
}

function appImageEvidence(artifact: { kind: string; target: string }): AppImageIdentity | undefined {
  if (artifact.kind !== 'appimage') return undefined;
  const identity = currentAppImageIdentity();
  if (!identity || identity.target !== artifact.target) throw new Error('The mounted AppImage identity changed');
  return identity;
}

function appImageIdentityMatches(identity: AppImageIdentity | undefined, target: string): boolean {
  if (!identity) return false;
  const current = currentAppImageIdentity();
  return !!current && current.target === target && current.appDir === identity.appDir &&
    current.executable === identity.executable && current.resources === identity.resources &&
    current.dev === identity.dev && current.ino === identity.ino && current.size === identity.size && current.mtimeMs === identity.mtimeMs;
}

/**
 * The published file an installation that cannot update itself should download, or null.
 *
 * macOS and a Linux `.deb` use this for a release that requires a new complete base.
 * Pointing their "Get update" at the exact file for this machine, instead of the release page,
 * saves the search for the right one of thirteen assets. The download still happens in the
 * user's browser, so macOS applies its normal quarantine and Gatekeeper checks to it.
 */
export function manualDownloadName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  appImage: string | undefined = process.env.APPIMAGE,
  packaged: boolean = app.isPackaged,
  kind = installationKind(platform, packaged, appImage)
): string | null {
  if (!packaged || (arch !== 'x64' && arch !== 'arm64')) return null;
  if (platform === 'darwin') return `${BUILD_CHANNEL === 'beta' ? 'OneCode-Beta' : 'OneCode'}-macOS-${arch}.dmg`;
  if (platform === 'linux' && kind === 'deb') return `${BUILD_CHANNEL === 'beta' ? 'OneCode-Beta-Linux' : 'OneCode-Linux'}-${arch}.deb`;
  return null;
}

/** Where "Get update" sends this installation: its exact file for `version`, else the page. */
export function manualDownloadUrl(version: string | null, name: string | null = manualDownloadName()): string {
  const page = BUILD_CHANNEL === 'beta' ? `https://github.com/${REPO}/releases?tab=pre-release-versions` : `https://github.com/${REPO}/releases/latest`;
  return version && /^\d+\.\d+\.\d+$/.test(version) && name ? `https://github.com/${REPO}/releases/download/${encodeURIComponent(releaseTagFor(version))}/${name}` : page;
}

/** `v2.0.3` -> `2.0.3`, and anything that is not a release tag -> null. */
export function releaseVersion(tag: unknown): string | null {
  if (typeof tag !== 'string') return null;
  const normalized = tag.trim();
  if (BUILD_CHANNEL === 'beta' && !/^beta-v\d+\.\d+\.\d+$/.test(normalized)) return null;
  if (BUILD_CHANNEL === 'stable' && /^beta-/i.test(normalized)) return null;
  const version = BUILD_CHANNEL === 'beta' ? normalized.slice('beta-v'.length) : normalized.replace(/^v/, '');
  return /^\d+\.\d+\.\d+$/.test(version) ? version : null;
}

const CLEAR: UpdateStatus = {
  current: APP_VERSION,
  latest: null,
  stage: 'idle',
  error: null,
  checkedAt: null,
  channel: LOCAL_BETA_UPDATE ? 'beta-branch' : 'release',
  currentRevision: null,
  latestRevision: null
};

let status: UpdateStatus = CLEAR;
let staged: { version: string; file: string; kind: 'installer' | 'appimage' | 'hotfix' | 'linux-hotfix' | 'mac-hotfix' | 'composite' | 'linux-composite'; target: string; digest: string; appImageIdentity?: AppImageIdentity; hotfix?: string; hotfixDigest?: string; baseVersion?: string; base?: LinuxBaseRelease; patchFile?: string; patchDigest?: string } | null = null;
type PreparedLayer = { layer: Awaited<ReturnType<typeof stageLinuxHotfix>>; successor: Awaited<ReturnType<typeof verifyLinuxSuccessor>> | null };
let preparedApplicationLayer: PreparedLayer | null = null;
let betaStaged: { config: LocalBetaUpdateConfig; currentRevision: string; targetRevision: string } | null = null;
let pass: Promise<void> | null = null;
let retentionPass: Promise<void> | null = null;
let retentionStarted = false;
/** Armed only after the requested version and canonical work have both been rechecked. */
let runAfterInstall = false;
let requestedVersion: string | null = null;
let requestedBetaRevision: string | null = null;
let requestedMode: 'when-idle' | 'now' = 'when-idle';
let installEpoch = 0;
let installPoll: ReturnType<typeof setTimeout> | null = null;
let installCheck: { epoch: number; run: Promise<void> } | null = null;
let quitForUpdate: (() => void) | null = null;
let prepareUpdateHandoff: ((version: string) => Promise<void>) | null = null;
let preflightUpdateShutdown: (() => Promise<void>) | null = null;
let busyProjection = updateBusyReasons;
let installTarget = currentWindowsInstallTarget;
let windowsDownload = downloadWindowsUpdate;
const listeners = new Set<() => void>();
/** Set by `startUpdateChecks`: only a scheduled app retries on its own. */
let recheck: ReturnType<typeof setInterval> | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let failures = 0;

export function onUpdateChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function updateStatus(): UpdateStatus {
  return { ...status, installation: installationKind(), installCommitted: runAfterInstall };
}

function set(next: Partial<UpdateStatus>): void {
  const targetChanged = next.latest !== undefined && status.latest !== next.latest ||
    next.latestRevision !== undefined && status.latestRevision !== next.latestRevision;
  status = { ...status, ...next };
  if (targetChanged) delete status.installError;
  if (status.stage !== 'downloading') {
    delete status.downloadPhase;
    delete status.downloadTotalBytes;
  }
  for (const listener of listeners) listener();
}

/** One progress projection for capsules, composite plans and full-image transfers. */
function reportDownload(bytes: number, total?: number): void {
  const percent = total ? Math.min(99, Math.floor(bytes / total * 100)) : undefined;
  // Publish small/unknown transfers too, without pushing every network chunk over IPC.
  if (status.downloadPhase !== 'transfer' || status.downloadBytes === undefined ||
      Math.abs(bytes - status.downloadBytes) >= 64 * 1024 || status.downloadPercent !== percent ||
      status.downloadTotalBytes !== total || bytes === total) {
    set({ downloadPhase: 'transfer', downloadBytes: bytes, downloadTotalBytes: total,
      downloadMegabytes: Math.floor(bytes / (1024 * 1024)), downloadPercent: percent });
  }
}

/**
 * Runs the check at startup, and keeps running it for as long as the app is open.
 *
 * The timer is unreferenced: it is a background courtesy, never a reason for the process to stay
 * alive, and the shutdown sequence does not have to know it exists.
 */
/** The note the handover leaves: which version was given to the installer. */
const handoffNote = () => path.join(app.getPath('userData'), 'updates', 'handoff.json');

/**
 * Says once when the last handover did not install (#1490). An installer that stops silently
 * (a folder that needs an administrator, a blocked unsigned file) left the next start on the old
 * version with nothing said. A start that is still older than the noted version reports it; a
 * start that is that version, or newer, just forgets the note.
 */
export async function restoreUpdateHandoff(): Promise<void> {
  if (!UPDATES_ENABLED) return;
  const linuxFailure = await linuxUpdateFailure();
  if (linuxFailure) {
    set({ notInstalled: linuxFailure.version });
    logWarn(`update: Linux ${linuxFailure.version} restart was not confirmed (${linuxFailure.error})`);
  }
  let note: { version?: unknown; schema?: number; status?: string; error?: string; at?: number; executable?: string } | null = null;
  try { note = JSON.parse(await readFile(handoffNote(), 'utf8')); } catch { return; }
  if (!note) return;
  // The external bootstrap owns its live handoff. Starting the successor must not erase it.
  const bootstrap = note?.schema === 1 || note?.schema === 2 || note?.schema === 3;
  if (bootstrap && note.status !== 'failed' && typeof note.at === 'number' && Date.now() - note.at < 30 * 60_000) return;
  // A detached installer can still own these files. Keep actual bootstrap receipts for
  // recovery; the helper archives success and the next explicit update replaces a failure.
  if (!bootstrap || !note.executable) await rm(handoffNote(), { force: true }).catch(() => undefined);
  const version = typeof note?.version === 'string' && /^\d+\.\d+\.\d+$/.test(note.version) ? note.version : null;
  if (version && isNewer(version, APP_VERSION)) {
    set({ notInstalled: version });
    logWarn(`update: ${version} installation did not finish; running ${APP_VERSION}${note?.error ? ` (${note.error})` : ''}`);
  } else if (version && note?.status === 'failed') {
    logWarn(`update: installed ${APP_VERSION} is running; prior bootstrap diagnostic${note.error ? ` (${note.error})` : ''}`);
  }
}

export function startUpdateChecks(): void {
  if (!UPDATES_ENABLED || (!app.isPackaged && !LOCAL_BETA_UPDATE)) return;
  if (!LOCAL_BETA_UPDATE) void restoreUpdateHandoff();
  if (recheck) clearInterval(recheck);
  recheck = setInterval(() => void checkForUpdates(), RECHECK_MS);
  recheck.unref();
  void checkForUpdates();
}

/** Run against the visible successor, waiting for the detached installer's terminal receipt.
 * A download already in progress keeps custody. A later download joins any active cleanup. */
export function retireUpdatesAfterReady(isQuitting: () => boolean): void {
  const installation = installationKind();
  if (retentionStarted || LOCAL_BETA_UPDATE || (installation !== 'windows' && installation !== 'appimage' && installation !== 'deb' && installation !== 'macos')) return;
  const executable = installation === 'appimage' ? currentAppImageIdentity()?.target : process.execPath;
  if (!executable) return;
  retentionStarted = true;
  const deadline = Date.now() + 60_000;
  const canContinue = () => !runAfterInstall && !isQuitting();
  const run = async () => {
    while (pass && canContinue()) await pass;
    if (!canContinue()) return;
    const work = retireUpdateStorage({
      userData: app.getPath('userData'), version: APP_VERSION, channel: BUILD_CHANNEL, installation, executable,
      activeLayer: activeApplicationLayer()?.root,
      protectedVersions: [staged?.version, staged?.baseVersion].filter((version): version is string => !!version)
    }, canContinue);
    retentionPass = work.then(() => {}, () => {});
    try {
      const result = await work;
      if (result.stages || result.snapshots) logInfo(`update: cleared ${result.stages} completed downloads and ${result.snapshots} obsolete application snapshots`);
      if ((result.waiting || result.failures) && canContinue() && Date.now() < deadline) {
        setTimeout(() => { void run(); }, result.waiting ? 1000 : 5000).unref();
      } else if (result.failures) {
        logWarn(`update: ${result.failures} obsolete update directories could not be cleared and will be checked again on startup`);
      }
    } catch {
      logWarn('update: could not finish clearing obsolete update files; they will be checked again on startup');
    } finally {
      retentionPass = null;
    }
  };
  void run();
}

/** After a pass: a failure is asked again soon, a success ends the waiting. */
function scheduleRetry(): void {
  if (retry) { clearTimeout(retry); retry = null; }
  if (!recheck) return;
  if (status.stage !== 'failed') { failures = 0; return; }
  const wait = RETRY_AFTER_FAILURE_MS[failures];
  if (wait === undefined) return;
  failures += 1;
  retry = setTimeout(() => { retry = null; void checkForUpdates(); }, wait);
  retry.unref();
}

/**
 * Asks again when the last answer is old: opening Settings calls this. Settings say "Up to date"
 * on the strength of the last check, and a six-hourly check can say that for hours after a
 * release (2.1.27 did, after 2.1.28 was out). A pass already running is shared, as always.
 */
export function checkForUpdatesIfStale(now = Date.now()): Promise<void> {
  if (status.checkedAt !== null && now - status.checkedAt < STALE_CHECK_MS) return pass ?? Promise.resolve();
  return checkForUpdates();
}

/**
 * Looks for a newer release and, if this installation can apply one, stages it.
 *
 * Concurrent callers get the pass that is already running, which is what keeps a second call
 * from downloading the same installer twice.
 */
export function checkForUpdates(): Promise<void> {
  if (runAfterInstall) return Promise.resolve();
  if (!UPDATES_ENABLED) return Promise.resolve();
  if (pass) return pass;
  const run = (retentionPass ? retentionPass.then(() => runAfterInstall ? undefined : runPass()) : runPass())
    .catch((err: Error) => {
      // This pass owns GitHub requests; keep its transport failure readable without
      // relabeling HTTP, filesystem or other diagnostics. The log keeps the original.
      const reason = !LOCAL_BETA_UPDATE && err instanceof TypeError && err.message === 'fetch failed' ? 'GitHub could not be reached' : err.message;
      set({ stage: 'failed', error: reason });
      logWarn(`update check failed: ${err.message}`);
    })
    .finally(() => {
      if (pass === run) pass = null;
      scheduleRetry();
      if (requestedBetaRevision && status.stage === 'ready') void checkBetaInstallIntent();
      else if (requestedVersion && status.stage === 'ready') void checkInstallIntent();
      else if ((requestedVersion || requestedBetaRevision) && status.stage !== 'checking') cancelUpdateInstall();
    });
  pass = run;
  return run;
}

async function runPass(): Promise<void> {
  if (LOCAL_BETA_UPDATE) {
    await runLocalBetaPass(LOCAL_BETA_UPDATE);
    return;
  }
  set({ stage: 'checking', error: null, betaFeedEmpty: false });
  const release = await latestVersion();
  // GitHub answered. From here the UI can tell "current" from "not asked yet", whatever the
  // rest of this pass does with the answer.
  set({ checkedAt: Date.now() });
  if (!release) {
    // A well-formed Beta feed with no Beta prerelease is a successful answer. Keep it distinct
    // from both a failed request and a claim that this build is the published latest release.
    staged = null;
    cancelUpdateInstall();
    set({ latest: null, stage: 'idle', betaFeedEmpty: BUILD_CHANNEL === 'beta' });
    return;
  }
  // A newly published selection retires the previous executable authority before any file replacement.
  if (staged?.version !== release.version || !isNewer(release.version, APP_VERSION)) { staged = null; cancelUpdateInstall(); }
  if (!isNewer(release.version, APP_VERSION)) {
    // Up to date, or ahead of the published release on a development build. Both mean nothing
    // to offer, and `latest` stays null so nothing in the UI claims otherwise.
    set({ latest: null, stage: 'idle' });
    return;
  }
  logInfo(`update: ${release.version} is available; this app is ${APP_VERSION}`);
  const artifact = stagedArtifact();
  const kind = installationKind();
  const hotfixCapable = artifact?.kind === 'installer' || artifact?.kind === 'appimage' || kind === 'deb' || kind === 'macos';
  const manualAvailability = async (knownDigests?: Map<string, string>): Promise<void> => {
    const name = manualDownloadName();
    const available = !name || (knownDigests ?? await releaseDigests(release.version)).has(name);
    set({ latest: available ? release.version : null, stage: 'idle' });
  };
  if (artifact?.kind === 'installer') {
    const target = await installTarget();
    if (!target) {
      logWarn('update: Windows internal update unavailable because the running installation registration could not be verified');
      staged = null; cancelUpdateInstall();
      set({ latest: release.version, stage: 'idle' });
      return;
    }
    artifact.target = target;
  }
  // `latest` and what is being done about it are set in one go. Published separately, the
  // renderer would paint one frame of "a new version exists, and this install updates by
  // hand" for every install, including the ones about to download it themselves.
  if (!artifact && !hotfixCapable) {
    await manualAvailability();
    return;
  }
  if (staged?.version === release.version) {
    set({ latest: release.version, stage: 'ready' });
    return;
  }
  // One read of the release's own checksums, for whichever of the two paths below runs. It is
  // both the manifest of what the release contains and the proof of what may be executed, so
  // neither adopting a file nor fetching one happens without it.
  const digests = await releaseDigests(release.version);
  const prefix = BUILD_CHANNEL === 'beta' ? 'OneCode-Beta-' : 'OneCode-';
  const hotfixPlatform = process.platform === 'linux' ? 'Linux-' : process.platform === 'darwin' ? 'macOS-' : '';
  const hotfixName = `${prefix}${hotfixPlatform}Hotfix-${process.arch}.json`;
  const hotfixDigest = hotfixCapable ? digests.get(hotfixName) : undefined;
  if (hotfixDigest) {
    const manifestFile = await adopt(release.version, hotfixName, hotfixDigest) ?? await download(release.version, hotfixName, hotfixDigest);
    const manifest = await readHotfixManifest(manifestFile, release.version);
    const compatible = await compatibleHotfix(manifestFile, release.version);
    if (compatible) {
      if (digests.get(manifest.archive) !== manifest.sha256) throw Error('The hotfix manifest differs from release checksums');
      set({ latest: release.version, stage: 'downloading', downloadPhase: 'verifying', downloadPercent: undefined, downloadBytes: undefined, downloadMegabytes: undefined });
      const file = await adopt(release.version, manifest.archive, manifest.sha256) ?? await download(release.version, manifest.archive, manifest.sha256, manifest.size, bytes => {
        reportDownload(bytes, manifest.size);
      });
      set({ downloadPhase: 'extracting', downloadBytes: manifest.size, downloadTotalBytes: manifest.size });
      const hotfix = await stageHotfix(file, manifest, manifest.platform === 'darwin' ? manifestFile : undefined);
      const hotfixDigest = await fileDigest(hotfix);
      staged = process.platform === 'linux'
        ? { version: release.version, file, kind: 'linux-hotfix', target: '', digest: manifest.sha256, hotfix, hotfixDigest,
          appImageIdentity: kind === 'appimage' ? appImageEvidence({ kind, target: currentAppImageIdentity()?.target ?? '' }) : undefined }
        : { version: release.version, file, kind: manifest.platform === 'darwin' ? 'mac-hotfix' : 'hotfix',
          target: artifact?.target ?? '', digest: manifest.sha256, hotfix, hotfixDigest };
      set({ latest: release.version, stage: 'ready', downloadPercent: 100 });
      logInfo(`update: ${release.version} application hotfix is verified and ready; native runtime retained`);
      return;
    }
    const needsBase = artifact && !digests.has(artifact.name) &&
      ((process.platform === 'win32' && artifact.kind === 'installer') || (process.platform === 'linux' && artifact.kind === 'appimage'));
    if (needsBase && manifest.base && manifest.base.platform !== 'darwin') {
      if (manifest.base.platform !== process.platform) throw Error('The hotfix names a base for another platform');
      if (digests.get(manifest.archive) !== manifest.sha256) throw Error('The hotfix manifest differs from release checksums');
      if (!isNewer(release.version, manifest.base.version)) throw Error('A hotfix-only release requires an earlier complete base');
      set({ latest: release.version, stage: 'downloading', downloadPhase: 'verifying', downloadPercent: undefined, downloadBytes: undefined, downloadMegabytes: undefined });
      const base = manifest.base, baseDigests = await releaseDigests(base.version), channelPrefix = BUILD_CHANNEL === 'beta' ? 'OneCode-Beta-' : 'OneCode-', descriptorName = `${channelPrefix}${process.platform === 'linux' ? 'Linux-Base' : 'Base'}-${process.arch}.json`, descriptorDigest = baseDigests.get(descriptorName);
      if (!descriptorDigest || baseDigests.get(base.installer) !== base.sha256) throw Error('The required full release does not publish its verified base');
      const descriptorFile = await adopt(base.version, descriptorName, descriptorDigest) ?? await download(base.version, descriptorName, descriptorDigest);
      const descriptor = baseRelease(JSON.parse(await readFile(descriptorFile, 'utf8')));
      for (const key of ['version','platform','arch','runtime','installer','size','sha256','channel','tag'] as const) if ((descriptor[key] ?? (key === 'channel' ? 'stable' : undefined)) !== (base[key] ?? (key === 'channel' ? 'stable' : undefined))) throw Error('The full release descriptor differs from the hotfix base');
      const total = manifest.size + base.size;
      const report = (bytes: number) => reportDownload(bytes, total);
      const baseFile = await adopt(base.version, base.installer, base.sha256) ?? await download(base.version, base.installer, base.sha256, base.size, report);
      if ((await stat(baseFile)).size !== base.size) throw Error('The base installer size differs');
      const file = await adopt(release.version, manifest.archive, manifest.sha256) ?? await download(release.version, manifest.archive, manifest.sha256, manifest.size, bytes => report(base.size + bytes));
      set({ downloadPhase: 'extracting', downloadBytes: total, downloadTotalBytes: total });
      const hotfix = await stageHotfix(file, manifest);
      staged = { version: release.version, file: baseFile, kind: base.platform === 'linux' ? 'linux-composite' : 'composite', target: artifact.target,
        digest: base.sha256, hotfix, hotfixDigest: await fileDigest(hotfix), baseVersion: base.version, patchFile: file, patchDigest: manifest.sha256,
        ...(base.platform === 'linux' ? { base, appImageIdentity: appImageEvidence(artifact) } : {}) };
      set({ latest: release.version, stage: 'ready', downloadPercent: 100 });
      logInfo(`update: ${release.version} complete base and application hotfix are verified and ready for one restart`);
      return;
    }
    logInfo('update: hotfix runtime differs; checking for a full installer');
    if (!artifact) { await manualAvailability(digests); return; }
    if (!digests.has(artifact.name)) { set({ latest: null, stage: 'idle' }); return; }
  }
  if (!artifact) { await manualAvailability(digests); return; }
  const expected = digests.get(artifact.name);
  if (!expected) {
    logInfo('update: ' + release.version + ' publishes no ' + artifact.name + '; release does not apply to this installation');
    set({ latest: null, stage: 'idle' });
    return;
  }
  set({ latest: release.version, stage: 'downloading', downloadPhase: 'verifying', downloadPercent: undefined, downloadBytes: undefined, downloadMegabytes: undefined });
  const carried = await adopt(release.version, artifact.name, expected);
  if (carried) {
    staged = { version: release.version, file: carried, kind: artifact.kind, target: artifact.target, digest: expected,
      appImageIdentity: appImageEvidence(artifact) };
    set({ latest: release.version, stage: 'ready' });
    logInfo(`update: ${release.version} was already downloaded and is ready to install`);
    return;
  }
  set({ latest: release.version, stage: 'downloading', downloadPhase: 'transfer', downloadPercent: 0, downloadBytes: undefined, downloadMegabytes: undefined });
  const file = artifact.kind === 'installer'
    ? await windowsDownload(release.version, artifact.name, downloadPercent => set({ downloadPercent }), release.tag)
    : await download(release.version, artifact.name, expected, undefined, (bytes, transportTotal) => {
      // Full AppImage releases do not publish their byte count in SHA256SUMS. Content-Length is
      // presentation only: SHA-256 remains the release authority and the completed file is never
      // accepted merely because it reached this transport-reported total.
      reportDownload(bytes, transportTotal);
    });
  set({ downloadPhase: 'verifying' });
  if ((await fileDigest(file)) !== expected) throw new Error('The downloaded update does not match the OneCode release checksum');
  const imageIdentity = appImageEvidence(artifact);
  if (artifact.kind === 'installer') {
    // Keep our own versioned, verified stage. Never remove the engine's old-installer cache.
    await mkdir(stagingDir(release.version), { recursive: true });
    const destination = path.join(stagingDir(release.version), artifact.name);
    await copyFile(file, `${destination}.part`);
    if (await fileDigest(`${destination}.part`) !== expected) {
      await rm(`${destination}.part`, { force: true });
      throw new Error('The downloaded update does not match the OneCode release checksum');
    }
    await rename(`${destination}.part`, destination);
    staged = { version: release.version, file: destination, kind: artifact.kind, target: artifact.target, digest: expected };
  } else {
    staged = { version: release.version, file, kind: artifact.kind, target: artifact.target, digest: expected, appImageIdentity: imageIdentity };
  }
  set({ stage: 'ready', downloadPercent: 100, downloadBytes: undefined, downloadMegabytes: undefined });
  logInfo(`update: ${release.version} is downloaded and ready to install`);
}

async function runLocalBetaPass(config: LocalBetaUpdateConfig): Promise<void> {
  set({ stage: 'checking', error: null, latest: null, latestRevision: null, channel: 'beta-branch' });
  const inspection = await inspectLocalBetaUpdate(config);
  set({
    checkedAt: Date.now(),
    currentRevision: inspection.currentRevision,
    latestRevision: inspection.latestRevision,
    betaRelation: inspection.relation
  });
  if (!inspection.latestRevision) {
    betaStaged = null;
    cancelUpdateInstall();
    set({ latest: null, stage: 'idle', downloadPercent: undefined });
    return;
  }
  if (betaStaged?.currentRevision !== inspection.currentRevision || betaStaged.targetRevision !== inspection.latestRevision) cancelUpdateInstall();
  betaStaged = { config, currentRevision: inspection.currentRevision, targetRevision: inspection.latestRevision };
  set({ latest: null, stage: 'ready', downloadPercent: 100 });
  logInfo(`update: Beta branch ${inspection.latestRevision.slice(0, 12)} is ready to fast-forward from ${inspection.currentRevision.slice(0, 12)}`);
}

/** Where one release's artifact is kept. Versioned, so no build is ever taken for another. */
function stagingDir(version: string): string {
  return path.join(app.getPath('userData'), 'updates', version);
}

/** The SHA-256 of a file already on disk. */
async function fileDigest(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * The artifact a previous run of this app already fetched and proved, or null for anything else.
 *
 * Staging is per version, so this is a question the file system alone can answer and there is no
 * second record of it to fall out of step. The digest is checked again, against the release's
 * own published sums rather than anything this app wrote beside the file: what makes an artifact
 * safe to hand to an installer is that it still matches what the release publishes, and a staged
 * update can sit here for days before anyone quits.
 *
 * Restarts reuse these bytes, but never restore installation intent. A later Install request
 * still checks the selected version, digest and exact registered installation again.
 */
async function adopt(version: string, name: string, expected: string): Promise<string | null> {
  const file = path.join(stagingDir(version), name);
  if (!existsSync(file)) return null;
  try {
    if ((await fileDigest(file)) !== expected) throw new Error('it is not the published file');
    return file;
  } catch (err) {
    logWarn(`update: the staged ${version} download cannot be reused (${(err as Error).message}); fetching it again`);
    return null;
  }
}

/** The one fact the release API is asked for: which version is newest. */
async function latestVersion(): Promise<{ version: string; tag: string } | null> {
  let response: Response;
  try {
    response = await get(BUILD_CHANNEL === 'beta'
      ? `https://api.github.com/repos/${REPO}/releases?per_page=100` : LATEST_RELEASE_API, CHECK_TIMEOUT_MS, {
      accept: 'application/vnd.github+json'
    });
  } catch (err) {
    // GitHub's API refuses unauthenticated calls once an address has spent its hourly quota, and
    // some networks get 403 outright (#1253). The public release page has no such quota.
    if (BUILD_CHANNEL === 'beta' || !/ answered (403|429)$/.test((err as Error).message)) throw err;
    return latestVersionFromPage();
  }
  const body = await response.json() as unknown;
  if (BUILD_CHANNEL === 'beta') {
    const candidate = selectBetaRelease(body);
    selectedReleaseTag = candidate?.tag ?? '';
    return candidate;
  }
  const candidate = body && typeof body === 'object' && !Array.isArray(body)
    ? body as { tag_name?: unknown } : undefined;
  const tag = candidate?.tag_name;
  const version = releaseVersion(tag);
  if (!version || typeof tag !== 'string') throw new Error(`the ${BUILD_CHANNEL} release feed has no usable channel tag`);
  selectedReleaseTag = tag;
  return { version, tag };
}

/** Select only a correctly shaped, exact Beta prerelease from GitHub's releases array. */
export function selectBetaRelease(body: unknown): { version: string; tag: string } | null {
  if (!Array.isArray(body)) throw new Error('the beta release feed returned an invalid response');
  const candidates: Array<{ version: string; tag: string }> = [];
  for (const item of body as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('the beta release feed returned a malformed release');
    const release = item as { tag_name?: unknown; prerelease?: unknown };
    if (typeof release.tag_name !== 'string' || typeof release.prerelease !== 'boolean') {
      throw new Error('the beta release feed returned a malformed release');
    }
    // Stable releases and other channels in the shared repository are valid entries but never
    // candidates for Beta. The tag grammar is exact; no stable fallback is possible here.
    if (!release.prerelease) continue;
    const version = /^beta-v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1];
    if (version) candidates.push({ version, tag: release.tag_name });
  }
  candidates.sort((left, right) => isNewer(left.version, right.version) ? -1 : isNewer(right.version, left.version) ? 1 : 0);
  return candidates[0] ?? null;
}

/**
 * The newest release from the public page, for when the API declines: `/releases/latest`
 * redirects to `/releases/tag/v<version>`. A HEAD request reads only where it lands, and only a
 * landing on github.com counts.
 */
async function latestVersionFromPage(): Promise<{ version: string; tag: string }> {
  const response = await fetch(`https://github.com/${REPO}/releases/latest`, {
    method: 'HEAD',
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    redirect: 'follow',
    headers: { 'user-agent': `onecode/${APP_VERSION}` }
  });
  if (!response.ok) throw new Error(`the release page answered ${response.status}`);
  let landed: URL | null = null;
  try { landed = new URL(response.url); } catch { landed = null; }
  const tag = landed?.origin === 'https://github.com' && landed.pathname.startsWith(`/${REPO}/releases/tag/`)
    ? /\/releases\/tag\/([^/]+)$/.exec(landed.pathname)?.[1] : undefined;
  const exactTag = tag ? decodeURIComponent(tag) : undefined;
  const version = releaseVersion(exactTag);
  if (!version || !exactTag) throw new Error('the release page named no usable version tag');
  selectedReleaseTag = exactTag;
  return { version, tag: exactTag };
}

/**
 * The SHA-256 of every artifact in a release, from the `SHA256SUMS.txt` the pipeline publishes
 * beside them (see .github/workflows/release.yml, which generates it with `sha256sum` over the
 * exact files it then uploads).
 *
 * This doubles as the manifest of what a release contains: a name that is not in here is not
 * something to download, and a file whose digest is not in here is not something to run.
 */
async function releaseDigests(version: string): Promise<Map<string, string>> {
  const response = await get(assetUrl(version, 'SHA256SUMS.txt'), CHECK_TIMEOUT_MS);
  const digests = new Map<string, string>();
  for (const line of (await response.text()).split('\n')) {
    // `sha256sum` writes "<64 hex>  <name>", with a binary/text marker on the second space.
    const match = /^([0-9a-f]{64})\s+[*\s]?(\S+)\s*$/.exec(line.trim());
    if (match) digests.set(match[2]!, match[1]!);
  }
  return digests;
}

/** The url of one release asset. Built here, never taken from a response body. */
function assetUrl(version: string, name: string, tag = releaseTagFor(version)): string {
  return `https://github.com/${REPO}/releases/download/${encodeURIComponent(tag)}/${name}`;
}

async function get(url: string, timeout: number | AbortSignal, headers: Record<string, string> = {}): Promise<Response> {
  const options: RequestInit = {
    signal: typeof timeout === 'number' ? AbortSignal.timeout(timeout) : timeout,
    redirect: 'follow',
    headers: { 'user-agent': `onecode/${APP_VERSION}`, ...headers }
  };
  let response: Response;
  try { response = await fetch(url, options); }
  catch (error) {
    if (!(error instanceof TypeError) || error.message !== 'fetch failed' || options.signal?.aborted) throw error;
    // Public read only. Chromium uses the host's normal proxy/certificate
    // integration when Node's transport cannot connect. Keep the same total
    // deadline, ordinary TLS validation and all release/digest checks.
    let network: typeof import('electron')['net'] | undefined;
    try { network = (await import('electron')).net; } catch { /* Non-Electron fixtures have no native transport. */ }
    if (!network?.fetch) throw error;
    try {
      response = await network.fetch(url, { ...options, credentials: 'omit', bypassCustomProtocolHandlers: true });
      logInfo('update: public read recovered through the native network transport');
    } catch { throw error; }
  }
  if (!response.ok) throw Object.assign(new Error(`${new URL(url).pathname.split('/').pop()} answered ${response.status}`), { status: response.status });
  return response;
}

/**
 * Fetches one release artifact into this app's own data directory, and proves it is that file.
 *
 * Every url here is built from the tag and the file name rather than read out of a response
 * body, for the same reason `extensionDownloadUrl` does it: the app decides what it downloads,
 * and no field in a reply can point it somewhere else.
 *
 * The artifact is then checked against the release's own published SHA-256, hashed as it
 * arrives so nothing is read twice. A length check would only catch a truncated download; this
 * is a file that becomes an executable installer the moment the app quits, so the bar is the
 * one the release pipeline already publishes for it. Anything that does not match is deleted
 * and staged as nothing.
 *
 * `.part` until it has passed: the rename is what publishes it, so a download that was
 * interrupted or is not the right file can never be handed to an installer.
 */
async function download(version: string, name: string, expected: string, size?: number, progress?: (bytes: number, transportTotal?: number) => void): Promise<string> {
  const dir = stagingDir(version);
  // Versioned staging never removes the download engine's current-installer/blockmap cache.
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  return receiveUpdateArtifact({ file, name, expected, size, progress,
    ...(progress ? { verifying: () => set({ downloadPhase: 'verifying' }) } : {}), stallMs: DOWNLOAD_STALL_MS,
    fetch: (signal, headers) => get(assetUrl(version, name), signal, headers) });
}

/**
 * Records that the user pressed Install, and says whether there was anything to install.
 *
 * It deliberately installs nothing itself. The handoff belongs at the end of the ordinary
 * shutdown sequence and nowhere else: that is what guarantees the bridge has drained, the child
 * processes are gone and every durable write has landed before an installer starts replacing
 * files underneath them. All this does is record that the user asked — which is also what makes
 * the difference between an explicitly requested update and an ordinary Quit, which installs nothing.
 *
 * Only checkInstallIntent calls this after its work and version fences pass.
 */
export function markInstallOnQuit(expectedVersion?: string): boolean {
  if (!UPDATES_ENABLED) return false;
  if (!staged || requestedVersion !== staged.version || (expectedVersion !== undefined && staged.version !== expectedVersion)) return false;
  runAfterInstall = true;
  if (recheck) clearInterval(recheck);
  if (retry) clearTimeout(retry);
  if (installPoll) clearTimeout(installPoll);
  recheck = null; retry = null; installPoll = null;
  set({ installCommitted: true });
  if (status.notInstalled) set({ notInstalled: null });
  return true;
}

/** Configured by the existing IPC/shutdown owner, never by the download engine. */
export function configureUpdateInstall(quit: () => void, prepare?: (version: string) => Promise<void>, preflight?: () => Promise<void>): void {
  quitForUpdate = quit;
  if (preflight) preflightUpdateShutdown = preflight;
  if (prepare) prepareUpdateHandoff = prepare;
}

export function cancelUpdateInstall(): boolean {
  if (runAfterInstall) return false;
  const wasRequested = requestedVersion !== null || requestedBetaRevision !== null;
  requestedVersion = null;
  requestedBetaRevision = null;
  requestedMode = 'when-idle';
  installEpoch++;
  runAfterInstall = false;
  if (installPoll) clearTimeout(installPoll);
  installPoll = null;
  if (status.installRequested || status.busyReasons?.length) set({ installRequested: false, installMode: undefined, busyReasons: [] });
  return wasRequested;
}

/** Version-bound intent does not survive restart or authorize an unrelated future release. */
export async function requestUpdateInstall(expectedVersion: string, mode: 'when-idle' | 'now' = 'when-idle'): Promise<'waiting' | 'restarting'> {
  if (runAfterInstall && expectedVersion === requestedVersion) return 'restarting';
  if (!quitForUpdate || !staged || status.stage !== 'ready' || expectedVersion !== staged.version || status.latest !== expectedVersion)
    throw new Error('This downloaded update is no longer current. Check for updates again.');
  requestedVersion = expectedVersion;
  requestedMode = mode;
  installEpoch++;
  if (installPoll) clearTimeout(installPoll);
  installPoll = null;
  set({ installRequested: true, installMode: mode, busyReasons: [], installError: undefined });
  await checkInstallIntent();
  if (status.latest === expectedVersion && status.installError) throw new Error(status.installError);
  return runAfterInstall ? 'restarting' : 'waiting';
}

export function localBetaUpdatesEnabled(): boolean {
  return LOCAL_BETA_UPDATE !== null;
}

export async function requestBetaUpdateInstall(expectedRevision: string): Promise<'waiting' | 'restarting'> {
  if (!quitForUpdate || !betaStaged || status.stage !== 'ready' || expectedRevision !== betaStaged.targetRevision || status.latestRevision !== expectedRevision)
    throw new Error('This Beta branch update is no longer current. Check for updates again.');
  requestedBetaRevision = expectedRevision;
  installEpoch++;
  if (installPoll) clearTimeout(installPoll);
  installPoll = null;
  set({ installRequested: true, busyReasons: [], installError: undefined });
  await checkBetaInstallIntent();
  if (status.latestRevision === expectedRevision && status.installError) throw new Error(status.installError);
  return runAfterInstall ? 'restarting' : 'waiting';
}

function deferBusyInstall(reasons: UpdateBusyReason[], check: () => Promise<void>): boolean {
  set({ busyReasons: reasons });
  if (!reasons.length) return false;
  installPoll = setTimeout(() => { installPoll = null; void check(); }, 2000);
  installPoll.unref();
  return true;
}

function checkInstallIntent(): Promise<void> {
  if (runAfterInstall) return Promise.resolve();
  const version = requestedVersion;
  const epoch = installEpoch;
  if (installCheck?.epoch === epoch) return installCheck.run;
  const mode = requestedMode;
  const whenIdle = mode === 'when-idle';
  const ready = staged;
  const current = () => installEpoch === epoch && requestedVersion === version && version !== null && staged === ready && ready?.version === status.latest && status.stage === 'ready';
  const run = (async () => {
    if (!current() || !ready) return;
    // Immediate installation commits against the verified artifact and target.
    // Task cleanup still runs in shutdown, where a hung owner has a deadline.
    const waitForIdle = async () => {
      const reasons = await busyProjection().catch((): UpdateBusyReason[] => ['unavailable']);
      return current() && !deferBusyInstall(reasons, checkInstallIntent);
    };
    if (whenIdle && !await waitForIdle()) return;
    try {
      if (await fileDigest(ready.file) !== ready.digest) throw new Error('The staged update changed after verification');
      if (ready.patchFile && await fileDigest(ready.patchFile) !== ready.patchDigest) throw new Error('The staged hotfix changed after verification');
      if (ready.hotfix && await fileDigest(ready.hotfix) !== ready.hotfixDigest) throw new Error('The staged hotfix manifest changed after verification');
      if ((ready.kind === 'installer' || ready.kind === 'hotfix' || ready.kind === 'composite') && await installTarget() !== ready.target)
        throw new Error('The OneCode installation registration changed');
      if ((ready.kind === 'appimage' || ready.kind === 'linux-composite') && !appImageIdentityMatches(ready.appImageIdentity, ready.target))
        throw new Error('The mounted AppImage identity changed');
    } catch (error) {
      if (current()) { staged = null; cancelUpdateInstall(); set({ stage: 'failed', error: (error as Error).message }); }
      return;
    }
    if (!current()) return;
    if (whenIdle) {
      if (!await waitForIdle()) return;
      try { await preflightUpdateShutdown?.(); }
      catch (error) {
        if (current()) { cancelUpdateInstall(); set({ installError: (error as Error).message }); }
        return;
      }
      if (!current() || !await waitForIdle()) return;
    }
    if (ready.kind === 'linux-hotfix' || ready.kind === 'mac-hotfix') {
      let layer: PreparedLayer['layer'] | undefined;
      try {
        if (!ready.hotfix) throw new Error('The application layer manifest is missing');
        if (ready.appImageIdentity && !appImageIdentityMatches(ready.appImageIdentity, ready.appImageIdentity.target))
          throw new Error('The mounted AppImage identity changed');
        const successor = ready.kind === 'linux-hotfix' ? await verifyLinuxSuccessor(ready.appImageIdentity?.target ?? process.execPath) : null;
        if (!current()) return;
        layer = ready.kind === 'mac-hotfix' ? await stageMacHotfix(ready.hotfix) : await stageLinuxHotfix(ready.hotfix);
        if (!current()) return;
        if (whenIdle && !await waitForIdle()) return;
        preparedApplicationLayer = { layer, successor };
        layer = undefined;
      } catch (error) {
        if (current()) { cancelUpdateInstall(); set({ installError: (error as Error).message }); }
        return;
      } finally {
        await layer?.discard().catch(() => undefined);
      }
    }
    if (current() && markInstallOnQuit(version!)) {
      if (mode === 'now') logInfo(`update: explicit immediate install of ${version}; stopping app-owned work through shutdown`);
      quitForUpdate!();
    }
  })().finally(() => { if (installCheck?.run === run) installCheck = null; });
  installCheck = { epoch, run };
  return run;
}

function checkBetaInstallIntent(): Promise<void> {
  const revision = requestedBetaRevision;
  const epoch = installEpoch;
  if (installCheck?.epoch === epoch) return installCheck.run;
  const ready = betaStaged;
  const current = () => installEpoch === epoch && requestedBetaRevision === revision && revision !== null && betaStaged === ready &&
    ready?.targetRevision === status.latestRevision && status.stage === 'ready';
  const run = (async () => {
    if (!current() || !ready) return;
    let reasons: UpdateBusyReason[];
    try { reasons = await busyProjection(); }
    catch { reasons = ['unavailable']; }
    if (!current()) return;
    if (!reasons.length) {
      try {
        await verifyLocalBetaUpdate(ready.config, ready.currentRevision, ready.targetRevision);
        reasons = await busyProjection();
      } catch (error) {
        if (!current()) return;
        cancelUpdateInstall(); set({ stage: 'failed', error: (error as Error).message }); return;
      }
    }
    if (!current()) return;
    if (deferBusyInstall(reasons, checkBetaInstallIntent)) return;
    try { await preflightUpdateShutdown?.(); }
    catch (error) {
      if (current()) { cancelUpdateInstall(); set({ installError: (error as Error).message }); }
      return;
    }
    if (!current()) return;
    reasons = await busyProjection().catch((): UpdateBusyReason[] => ['unavailable']);
    if (!current() || deferBusyInstall(reasons, checkBetaInstallIntent)) return;
    runAfterInstall = true;
    quitForUpdate!();
  })().finally(() => { if (installCheck?.run === run) installCheck = null; });
  installCheck = { epoch, run };
  return run;
}

/**
 * Hands a staged update to the platform, during the quit this app is already performing.
 *
 * This is the only thing that installs anything, and it runs at the end of the shutdown
 * sequence — after the bridge, the child processes and every durable flush — so the version the
 * user next starts is the new one and nothing was interrupted to achieve that.
 *
 * Windows gets the NSIS installer in silent mode. It is a per-user install by default
 * (electron-builder.yml sets `perMachine: false`), so `/S` needs no elevation and shows no prompt.
 * But the installer lets people choose the folder, and in one an administrator created (a custom
 * D:\\ path, C:\\Program Files) the silent installer stops on its access step for lack of rights,
 * with nothing said (#1490). There it is started through Windows' own permission prompt instead.
 * Detached, because this process is about to stop existing.
 *
 * An AppImage has no installer: the file that is running is the whole application, so the update
 * is a rename over it. A rename rather than a copy, because the running AppImage is mounted from
 * that path — writing through it would corrupt the process that is still shutting down, while a
 * rename gives the new build a new inode and leaves the old one alive until it exits.
 */
/**
 * Whether the installer's own first step will succeed without an administrator.
 *
 * Every install and update re-grants the Chromium sandbox read access on the app folder
 * (scripts/windows-installer-acl.nsh). Changing a folder's permissions needs more than writing
 * files into it: in a folder an administrator created, a user may write but not re-grant, and the
 * silent installer then stops on that step with nothing said (#1490). So the app repeats exactly
 * that idempotent grant first. An icacls exit code means the installer would fail the same way;
 * an icacls that cannot start at all says nothing, and the update keeps the silent path.
 */
const probeInstallFolder = (folder: string): Promise<boolean> => new Promise(resolve => {
  const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
  execFile(icacls, [folder, '/grant', '*S-1-15-2-2:(OI)(CI)(RX)', '/Q'], { windowsHide: true, timeout: 15_000 },
    err => resolve(!err || typeof (err as NodeJS.ErrnoException & { code?: unknown }).code !== 'number'));
});
let installFolderAccess = probeInstallFolder;

/** Test seam: answers whether the installer could re-grant the app folder's access by itself. */
export function setInstallFolderAccessForTests(probe: (folder: string) => Promise<boolean>): void {
  installFolderAccess = probe;
}

export const UPDATE_HANDOFF_MS = process.platform === 'linux' ? 120_000 : 30_000;

/** Connector refresh is part of the bounded cleanup for an explicit Update now. */
export async function prepareImmediateUpdateRefresh(): Promise<void> {
  if (runAfterInstall && requestedMode === 'now' && staged?.version === requestedVersion)
    await prepareUpdateHandoff?.(staged.version);
}

export async function applyStagedUpdate(): Promise<void> {
  if (!UPDATES_ENABLED) return;
  if (LOCAL_BETA_UPDATE && runAfterInstall && requestedBetaRevision === betaStaged?.targetRevision) {
    const ready = betaStaged;
    betaStaged = null;
    requestedBetaRevision = null;
    runAfterInstall = false;
    try {
      await startLocalBetaUpdate(ready.config, ready.currentRevision, ready.targetRevision, process.pid);
      logInfo(`update: handed Beta branch ${ready.targetRevision.slice(0, 12)} to the local fast-forward updater`);
    } catch (err) {
      logWarn(`could not hand off the local Beta update: ${(err as Error).message}`);
    }
    return;
  }
  // Downloading alone never grants execution, including ordinary Quit or OS shutdown.
  if (!runAfterInstall || requestedVersion !== staged?.version) return;
  const ready = staged;
  const relaunch = runAfterInstall;
  const prepare = requestedMode === 'now' ? null : prepareUpdateHandoff;
  const preparedLayer = preparedApplicationLayer;
  preparedApplicationLayer = null;
  staged = null;
  runAfterInstall = false;
  if (!ready) return;
  try {
    if (ready.kind === 'mac-hotfix') {
      if (!preparedLayer) throw new Error('The verified macOS application layer was not prepared');
      await prepare?.(ready.version);
      await preparedLayer.layer.activate(async () => { app.relaunch(); });
      return;
    }
    if (ready.kind === 'linux-hotfix') {
      if (!preparedLayer?.successor) throw new Error('The verified Linux application layer was not prepared');
      const successor = preparedLayer.successor;
      if (ready.appImageIdentity && !appImageIdentityMatches(ready.appImageIdentity, ready.appImageIdentity.target))
        throw new Error('The mounted AppImage identity changed');
      await prepare?.(ready.version);
      await preparedLayer.layer.activate(async () => {
        await startLinuxUpdate({ version: ready.version, executable: successor.executable,
          digest: successor.digest, installation: ready.appImageIdentity ? 'appimage' : 'deb',
          browserUserData: explicitBrowserUserData(), bridgePorts: launchBridgePorts() }, successor);
      });
      return;
    }
    if ((await fileDigest(ready.file)) !== ready.digest) throw new Error('the staged artifact changed after verification');
    if (ready.patchFile && await fileDigest(ready.patchFile) !== ready.patchDigest) throw new Error('the staged hotfix changed after verification');
    if (ready.hotfix && await fileDigest(ready.hotfix) !== ready.hotfixDigest) throw new Error('the staged hotfix manifest changed after verification');
    if (ready.kind === 'installer' || ready.kind === 'hotfix' || ready.kind === 'composite') {
      // `--updated` tells the assisted NSIS installer this is an upgrade of the install it
      // already owns, so it keeps the location and the shortcuts instead of asking about them.
      // This handoff exists only after the user requested installation; normal Quit cannot enter.
      if (!ready.target || await installTarget() !== ready.target) throw new Error('The OneCode installation registration changed');
      // The ordinary Install when done path also refreshes changed Core schemas
      // after restart, without enabling the global automatic-refresh preference.
      await prepare?.(ready.version);
      // NSIS /D must be the final, unquoted argument. It names only the verified current install.
      const elevate = ready.kind !== 'hotfix' && process.platform === 'win32' && !(await installFolderAccess(path.dirname(process.execPath)));
      await startWindowsUpdate({ ...ready, elevate, note: handoffNote(), resources: process.resourcesPath,
        executable: process.execPath, pid: process.pid, log: path.join(app.getPath('userData'), 'app.log'),
        userData: app.getPath('userData'), browserUserData: explicitBrowserUserData(),
        bridgePorts: launchBridgePorts() });
    } else {
      if (!appImageIdentityMatches(ready.appImageIdentity, ready.target))
        throw new Error('The mounted AppImage identity changed');
      const next = `${ready.target}.new`;
      // Never follow or overwrite a pre-existing `.new` link/path next to the application.
      await copyFile(ready.file, next, constants.COPYFILE_EXCL);
      try {
        await chmod(next, 0o755);
        if (await fileDigest(next) !== ready.digest) throw new Error('The copied AppImage changed after verification');
        await prepare?.(ready.version);
        const replace = async () => {
          if (!appImageIdentityMatches(ready.appImageIdentity, ready.target)) throw new Error('The mounted AppImage identity changed');
          await rename(next, ready.target);
        };
        if (ready.kind === 'linux-composite') {
          if (!ready.hotfix || !ready.base) throw new Error('The combined Linux update has no verified base and application layer');
          // Publish the layer for the verified successor before swapping its base.
          // No intermediate base is launched; a failed swap restores the prior receipt.
          await activateLinuxHotfix(ready.hotfix, { base: ready.base, replace });
        } else await replace();
      } catch (error) {
        await rm(next, { force: true }).catch(() => undefined);
        throw error;
      }
    }
    if (relaunch && ['appimage', 'linux-composite'].includes(ready.kind)) {
      const executable = ready.target;
      if (!executable) throw new Error('The Linux successor installation is missing');
      await startLinuxUpdate({ version: ready.version, executable,
        digest: ready.digest, installation: 'appimage',
        browserUserData: explicitBrowserUserData(), bridgePorts: launchBridgePorts() });
      return;
    }
    logInfo(
      relaunch
        ? `update: installing ${ready.version} now; the app starts itself again as the new version`
        : `update: ${ready.version} handed over; the next start of this app is the new version`
    );
  } catch (err) {
    // Nothing is retried and nothing is left half-applied. The next app start checks again.
    logWarn(`could not apply the staged ${ready.version} update: ${(err as Error).message}`);
  } finally { await preparedLayer?.layer.discard().catch(() => undefined); }
}

/** Test seam: forgets the pass, the staged file and everything reported about them. */
export function resetUpdateForTests(): void {
  preparedApplicationLayer = null;
  runAfterInstall = false;
  cancelUpdateInstall();
  busyProjection = updateBusyReasons; installTarget = currentWindowsInstallTarget; windowsDownload = downloadWindowsUpdate;
  quitForUpdate = null; prepareUpdateHandoff = null; preflightUpdateShutdown = null; installCheck = null;
  installFolderAccess = probeInstallFolder;
  status = CLEAR;
  staged = null;
  betaStaged = null;
  pass = null;
  retentionPass = null;
  retentionStarted = false;
  runAfterInstall = false;
  listeners.clear();
  if (recheck) clearInterval(recheck);
  if (retry) clearTimeout(retry);
  recheck = null; retry = null; failures = 0; selectedReleaseTag = '';
}

/** Isolated tests supply existing-owner projections and a download engine without native actions. */
export function configureUpdateForTests(options: {
  busy?: typeof updateBusyReasons; target?: typeof currentWindowsInstallTarget; download?: typeof downloadWindowsUpdate;
}): void {
  if (options.busy) busyProjection = options.busy;
  if (options.target) installTarget = options.target;
  if (options.download) windowsDownload = options.download;
}
