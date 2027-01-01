import { execFile } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ExternalChatBrowser } from './browser.js';

const readPlist = promisify(execFile);
const bundleIds: Record<ExternalChatBrowser, ReadonlySet<string>> = {
  chrome: new Set(['com.google.chrome', 'com.google.chrome.beta', 'com.google.chrome.dev', 'com.google.chrome.canary', 'org.chromium.chromium']),
  edge: new Set(['com.microsoft.edgemac', 'com.microsoft.edgemac.beta', 'com.microsoft.edgemac.dev', 'com.microsoft.edgemac.canary']),
  brave: new Set(['com.brave.browser', 'com.brave.browser.beta', 'com.brave.browser.dev', 'com.brave.browser.nightly']),
  firefox: new Set(['org.mozilla.firefox', 'org.mozilla.firefoxdeveloperedition', 'org.mozilla.nightly', 'org.mozilla.firefoxnightly']),
};

export async function macBrowserExecutable(bundle: string, browser: ExternalChatBrowser): Promise<string | null> {
  if (!path.posix.isAbsolute(bundle) || path.posix.extname(bundle).toLowerCase() !== '.app') return null;
  try {
    const root = await fs.realpath(bundle);
    const info = path.join(root, 'Contents', 'Info.plist');
    const { stdout } = await readPlist('/usr/bin/plutil', ['-convert', 'json', '-o', '-', info], { timeout: 5_000, maxBuffer: 256_000 });
    const { CFBundleIdentifier: identifier, CFBundleExecutable: name } = JSON.parse(stdout);
    if (typeof identifier !== 'string' || !bundleIds[browser].has(identifier.toLowerCase()) ||
        typeof name !== 'string' || !name || name === '.' || name === '..' || /[\/\\\0]/.test(name)) return null;
    const directory = path.join(root, 'Contents', 'MacOS');
    const executable = await fs.realpath(path.join(directory, name));
    if (!executable.startsWith(directory + path.sep) || !(await fs.stat(executable)).isFile()) return null;
    await fs.access(executable, constants.X_OK);
    return executable;
  } catch { return null; }
}
