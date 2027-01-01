import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import yaml from 'js-yaml';
import { LINUX_DICTATION_RUNTIME, NODE_RUNTIME, RIPGREP, TUNNEL_CLIENT } from './packaging-versions.mjs';
import { assertWindowsPackageIsolation } from './verify-windows-package.mjs';
import { normalizeArch, normalizePlatform, PLATFORM_INFO } from './packaging-targets.mjs';
import hotfixContract from '../resources/updater/hotfix-contract.cjs';

const repository = path.resolve(import.meta.dirname, '..');
const releaseDir = path.join(repository, process.env.ONECODE_PACKAGE_OUTPUT === 'release-beta' ? 'release-beta' : 'release');

function argValue(name, fallback) {
  const direct = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  if (direct) return direct.slice(name.length + 3);
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const targetPlatform = normalizePlatform(argValue('platform', process.platform));
const targetArch = normalizeArch(argValue('arch', process.arch));

function packageRootCandidates() {
  if (targetPlatform === 'win32') {
    return targetArch === 'x64'
      ? [path.join(releaseDir, 'win-unpacked'), path.join(releaseDir, 'win-x64-unpacked')]
      : [path.join(releaseDir, 'win-arm64-unpacked')];
  }
  if (targetPlatform === 'darwin') {
    return targetArch === 'x64' ? [path.join(releaseDir, 'mac'), path.join(releaseDir, 'mac-x64')] : [path.join(releaseDir, 'mac-arm64')];
  }
  return targetArch === 'x64'
    ? [path.join(releaseDir, 'linux-unpacked'), path.join(releaseDir, 'linux-x64-unpacked')]
    : [path.join(releaseDir, 'linux-arm64-unpacked')];
}

const explicitRoot = argValue('root', null);
const packageRoot = explicitRoot ? path.resolve(explicitRoot) : packageRootCandidates().find((candidate) => existsSync(candidate));
if (!packageRoot) throw new Error(`Could not find unpacked ${targetPlatform}-${targetArch} package under ${releaseDir}`);

const sourcePackage = JSON.parse(readFileSync(path.join(repository, 'package.json'), 'utf8'));
const expectedVersion = sourcePackage.version;
const channel = process.env.ONECODE_BUILD_CHANNEL === 'beta' ? 'beta' : 'stable';
const product = channel === 'beta' ? 'OneCode Beta' : 'OneCode';
const expectedElectronVersion = sourcePackage.devDependencies?.electron;
if (!/^\d+\.\d+\.\d+$/.test(expectedElectronVersion ?? '')) {
  throw new Error(`Electron must be pinned to an exact release version, got ${JSON.stringify(expectedElectronVersion)}`);
}
const suffix = PLATFORM_INFO[targetPlatform].executableSuffix;
const tunnelTarget = TUNNEL_CLIENT.targets[targetPlatform][targetArch];
const upstreamOs = PLATFORM_INFO[targetPlatform].upstreamOs;
const tunnelLicenseStem = `tunnel-client-${TUNNEL_CLIENT.version}-${upstreamOs}-${tunnelTarget.upstreamArch}`;
const nativeDir = `${targetPlatform}-${targetArch}`;

let resourcesDir;
let appExecutable;
if (targetPlatform === 'darwin') {
  const appBundle = path.join(packageRoot, `${product}.app`);
  resourcesDir = path.join(appBundle, 'Contents', 'Resources');
  appExecutable = path.join(appBundle, 'Contents', 'MacOS', product);
} else {
  resourcesDir = path.join(packageRoot, 'resources');
  appExecutable = path.join(packageRoot, targetPlatform === 'win32' ? channel === 'beta' ? 'onecode-beta.exe' : 'OneCode.exe' : channel === 'beta' ? 'onecode-beta' : 'onecode');
}

function required(relative) {
  const target = path.join(resourcesDir, ...relative.split('/'));
  if (!statSync(target).isFile()) throw new Error(`Packaged runtime is missing ${relative}`);
  return target;
}

if (targetPlatform === 'win32' || targetPlatform === 'linux') {
  const icon = readFileSync(required('runtime-icon.png'));
  if (!icon.equals(readFileSync(path.join(repository, 'build/runtime-icon.png')))) throw new Error('Packaged window/taskbar icon differs from OneCode branding');
}
if (targetPlatform === 'win32' && !readFileSync(required('runtime-icon.ico')).equals(readFileSync(path.join(repository, 'build/icon.ico')))) {
  throw new Error('Packaged Explorer taskbar icon differs from OneCode branding');
}

for (const relative of [
  'app.asar',
  'LICENSE',
  'THIRD-PARTY-NOTICES.txt',
  'LICENSE.electron.txt',
  'LICENSES.chromium.html',
  'extension/manifest.json',
  'extension/background.js',
  'extension/chatgpt-dom.js',
  'extension/gemini-dom.js',
  'extension/gemini-native.js',
  'extension/native-video-transfer.js',
  'extension/content.js',
  'extension/fiber.js',
  'extension/overlay.css',
  'extension/popup.html',
  'extension/popup.css',
  'extension/popup.js',
  'extension/icons/icon16.png',
  'extension/icons/icon32.png',
  'extension/icons/icon48.png',
  'extension/icons/icon128.png',
  `tunnel/tunnel-client${suffix}`,
  `tunnel/cloudflared${suffix}`,
  'tunnel/VERSION',
  'tunnel/LICENSE',
  'tunnel/NOTICE',
  `tunnel/${tunnelLicenseStem}-licenses.txt`,
  `tunnel/${tunnelLicenseStem}.spdx.json`,
  `rg/rg${suffix}`,
  'rg/VERSION',
  'rg/COPYING',
  'rg/LICENSE-MIT',
  'rg/UNLICENSE',
  'app.asar.unpacked/node_modules/sharp/LICENSE',
  'app.asar.unpacked/node_modules/node-pty/LICENSE',
  'app.asar.unpacked/node_modules/tree-sitter/LICENSE',
  'app.asar.unpacked/node_modules/tree-sitter-bash/LICENSE',
  `app.asar.unpacked/node_modules/tree-sitter/prebuilds/${nativeDir}/tree-sitter.node`,
  `app.asar.unpacked/node_modules/tree-sitter-bash/prebuilds/${nativeDir}/tree-sitter-bash.node`
]) required(relative);

const skillPath = 'skills/onecode-gemini/SKILL.md';
if (!readFileSync(required(skillPath)).equals(readFileSync(path.join(repository, 'resources', ...skillPath.split('/')))))
  throw new Error('Packaged Gemini skill differs from the public source asset');
const chatgptSkillPath = 'skills/onecode-chatgpt/SKILL.md';
if (!readFileSync(required(chatgptSkillPath)).equals(readFileSync(path.join(repository, ...chatgptSkillPath.split('/')))))
  throw new Error('Packaged ChatGPT skill differs from the public source asset');
const claudeSkillPath = 'skills/onecode-claude/SKILL.md';
if (!readFileSync(required(claudeSkillPath)).equals(readFileSync(path.join(repository, 'resources', ...claudeSkillPath.split('/')))))
  throw new Error('Packaged provider skill differs from the public source asset');
if (!/^---\r?\nname: onecode\r?\n/.test(readFileSync(required(claudeSkillPath), 'utf8')))
  throw new Error('Packaged provider skill does not use its accepted native name');

if (targetPlatform === 'win32') {
  if (existsSync(path.join(resourcesDir, 'app.asar.unpacked/node_modules/ssh2/util/pagent.exe'))) {
    throw new Error('The bundled SSH client must use OneCode’s own key without a native SSH agent helper.');
  }
  if (process.platform === 'win32') {
    // Installation confirmation reads Windows version resources, not app.asar.
    // Check the executable and any completed installer so stale builder overrides
    // cannot ship a new product version with an old FileVersion.
    const expectedWindows = expectedVersion.split('.').concat('0').slice(0, 4).join('.');
    const installer = path.join(releaseDir, `${channel === 'beta' ? 'OneCode-Beta' : 'OneCode'}-Setup-${targetArch}.exe`);
    for (const file of [appExecutable, ...(process.argv.includes('--check-installer') ? [installer] : [])]) {
      const literal = file.replaceAll("'", "''");
      const command = `$ErrorActionPreference='Stop'; (Get-Item -LiteralPath '${literal}').VersionInfo | Select-Object FileVersion,ProductVersion | ConvertTo-Json -Compress`;
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true });
      if (result.status !== 0) throw new Error(`Cannot inspect Windows version resources: ${path.basename(file)}`);
      const version = JSON.parse(result.stdout.trim());
      const normalized = value => String(value).split('.').concat('0').slice(0, 4).join('.');
      if (normalized(version.FileVersion) !== expectedWindows || normalized(version.ProductVersion) !== expectedWindows)
        throw new Error(`Windows version resources differ from ${expectedVersion}: ${path.basename(file)}`);
    }
  }
  const update = yaml.load(readFileSync(required('app-update.yml'), 'utf8'));
  if (update?.provider !== 'github' || update.owner !== 'hassanradwannn' || update.repo !== 'OneCode' ||
      update.updaterCacheDirName !== (channel === 'beta' ? 'onecode-beta-updater' : 'onecode-updater')) throw new Error('Packaged Windows update configuration is missing or incorrect');
  const isolation = assertWindowsPackageIsolation(resourcesDir);
  process.stdout.write(`Windows package isolation verified (${isolation.ownedFiles} app-owned text files).\n`);
  for (const file of ['node.exe', 'LICENSE', 'SHASUMS256.txt', 'runtime.json', 'node_modules/npm/LICENSE',
    'node_modules/npm/package.json', 'node_modules/npm/bin/npm-cli.js', 'node_modules/npm/bin/npx-cli.js']) required(`node/${file}`);
  required('WINDOWS-SETUP.md');
  for (const file of ['windows-update-helper.cjs', 'hotfix-contract.cjs', 'legacy-relaunch.ps1']) {
    if (!readFileSync(required(`updater/${file}`)).equals(readFileSync(path.join(repository, 'resources/updater', file))))
      throw new Error(`Packaged updater differs from source: ${file}`);
  }
  const node = JSON.parse(readFileSync(path.join(resourcesDir, 'node/runtime.json'), 'utf8'));
  if (node.version !== NODE_RUNTIME.version || node.arch !== targetArch || node.platform !== 'win32' ||
      node.sha256 !== NODE_RUNTIME.targets.win32[targetArch].sha256) throw new Error('Packaged Node runtime does not match its official target pin');
  const binary = readFileSync(path.join(resourcesDir, 'node/node.exe'));
  const pe = binary.readUInt32LE(0x3c);
  if (binary.toString('ascii', 0, 2) !== 'MZ' || binary.toString('ascii', pe, pe + 4) !== 'PE\0\0' ||
      binary.readUInt16LE(pe + 4) !== (targetArch === 'x64' ? 0x8664 : 0xaa64)) throw new Error('Packaged Node executable has the wrong Windows architecture');
  required(`THIRD-PARTY-NOTICES-sharp-win32-${targetArch}.md`);
  required(`app.asar.unpacked/node_modules/@img/sharp-win32-${targetArch}/LICENSE`);
  required(`app.asar.unpacked/node_modules/node-pty/prebuilds/${nativeDir}/conpty.node`);
  required(`app.asar.unpacked/node_modules/node-pty/prebuilds/${nativeDir}/conpty_console_list.node`);
  required(`app.asar.unpacked/node_modules/node-pty/prebuilds/${nativeDir}/conpty/OpenConsole.exe`);
} else {
  required(`THIRD-PARTY-NOTICES-sharp-libvips-${targetPlatform}-${targetArch}.md`);
  required(`app.asar.unpacked/node_modules/@img/sharp-${targetPlatform}-${targetArch}/LICENSE`);
  // The pinned sharp-libvips 1.3.2 npm packages declare LGPL-3.0-or-later in package.json
  // but do not ship a LICENSE file. Require the metadata + version manifest they actually
  // publish instead of making every macOS/Linux smoke test fail on an invented file.
  required(`app.asar.unpacked/node_modules/@img/sharp-libvips-${targetPlatform}-${targetArch}/package.json`);
  required(`app.asar.unpacked/node_modules/@img/sharp-libvips-${targetPlatform}-${targetArch}/versions.json`);
  required(`app.asar.unpacked/node_modules/node-pty/prebuilds/${nativeDir}/pty.node`);
  if (targetPlatform === 'darwin') required(`app.asar.unpacked/node_modules/node-pty/prebuilds/${nativeDir}/spawn-helper`);
  for (const file of ['bin/node', 'LICENSE', 'SHASUMS256.txt', 'runtime.json', 'lib/node_modules/npm/LICENSE',
    'lib/node_modules/npm/package.json', 'lib/node_modules/npm/bin/npm-cli.js', 'lib/node_modules/npm/bin/npx-cli.js']) required(`node/${file}`);
  const node = JSON.parse(readFileSync(path.join(resourcesDir, 'node/runtime.json'), 'utf8'));
  if (node.version !== NODE_RUNTIME.version || node.arch !== targetArch || node.platform !== targetPlatform ||
      node.sha256 !== NODE_RUNTIME.targets[targetPlatform][targetArch].sha256) throw new Error('Packaged Node runtime does not match its official target pin');
  if (targetPlatform === 'linux') {
    required('linux/dictation.py');
    for (const file of [
      'runtime.json',
      'lib/libpocketsphinx.so.3',
      'lib/libsphinxbase.so.3',
      'model/en-us/cmudict-en-us.dict',
      'model/en-us/en-us.lm.bin',
      'model/en-us/en-us/mdef',
      'licenses/pocketsphinx.copyright',
      'licenses/sphinxbase.copyright'
    ]) required(`linux/runtime/${file}`);
    const dictation = JSON.parse(readFileSync(path.join(resourcesDir, 'linux/runtime/runtime.json'), 'utf8'));
    if (dictation.id !== LINUX_DICTATION_RUNTIME.id || dictation.arch !== targetArch ||
        dictation.pythonAbi !== LINUX_DICTATION_RUNTIME.pythonAbi) throw new Error('Packaged Linux dictation runtime does not match its pinned target');
    const expectedPackages = [...LINUX_DICTATION_RUNTIME.packages[targetArch], LINUX_DICTATION_RUNTIME.packages.model];
    if (dictation.packages.length !== expectedPackages.length || expectedPackages.some(expected =>
      !dictation.packages.some(actual => actual.file === expected.file && actual.sha256 === expected.sha256))) {
      throw new Error('Packaged Linux dictation package inventory does not match its verified pins');
    }
  }
  if (targetPlatform === 'darwin') {
    required('desktop/macos-desktop-addon.node');
    required('desktop/libcos-desktop.dylib');
    required('desktop/macos-dictation');
  }
}

if (targetPlatform === 'linux') {
  for (const file of ['linux-update-helper.cjs', 'hotfix-contract.cjs']) {
    if (!readFileSync(required(`updater/${file}`)).equals(readFileSync(path.join(repository, 'resources/updater', file))))
      throw new Error(`Packaged Linux updater differs from source: ${file}`);
  }
}

const extensionManifest = JSON.parse(readFileSync(path.join(resourcesDir, 'extension', 'manifest.json'), 'utf8'));
if (extensionManifest.version !== expectedVersion) {
  throw new Error(`Packaged extension ${extensionManifest.version} does not match app ${expectedVersion}`);
}
const tunnelVersion = readFileSync(path.join(resourcesDir, 'tunnel', 'VERSION'), 'utf8').trim();
const rgVersion = readFileSync(path.join(resourcesDir, 'rg', 'VERSION'), 'utf8').trim();
const cuaVersion = readFileSync(required('cua-driver/VERSION'), 'utf8').trim();
if (!/^\d+\.\d+\.\d+$/.test(cuaVersion)) throw new Error('Packaged CUA Driver version is missing');
const cuaExecutable = required(targetPlatform === 'win32' ? 'cua-driver/cua-driver.exe' : targetPlatform === 'darwin'
  ? 'cua-driver/CuaDriver.app/Contents/MacOS/cua-driver' : 'cua-driver/cua-driver');
if (targetPlatform === 'win32') required('cua-driver/cua-driver-uia.exe');
if (targetPlatform === 'darwin') required('cua-driver/CuaDriver.app/Contents/Info.plist');
required('cua-driver/LICENSE');
required('cua-driver/skills/cua-driver/SKILL.md');
if (tunnelVersion !== TUNNEL_CLIENT.version) throw new Error(`Packaged tunnel-client ${tunnelVersion} != ${TUNNEL_CLIENT.version}`);
if (rgVersion !== RIPGREP.version) throw new Error(`Packaged ripgrep ${rgVersion} != ${RIPGREP.version}`);

for (const packageName of readdirSync(path.join(resourcesDir, 'app.asar.unpacked', 'node_modules', '@img')).filter((name) => name.startsWith('sharp-'))) {
  const expected = targetPlatform === 'win32'
    ? new Set([`sharp-win32-${targetArch}`])
    : new Set([`sharp-${targetPlatform}-${targetArch}`, `sharp-libvips-${targetPlatform}-${targetArch}`]);
  if (!expected.has(packageName)) throw new Error(`Packaged wrong-target Sharp payload ${packageName}`);
}

const koffiPackages = path.join(resourcesDir, 'app.asar.unpacked', 'node_modules', '@koromix');
const koffiBinaries = existsSync(koffiPackages) ? readdirSync(koffiPackages).filter(name => name.startsWith('koffi-')) : [];
if (targetPlatform === 'win32') {
  if (koffiBinaries.length !== 1 || koffiBinaries[0] !== `koffi-win32-${targetArch}`) throw new Error('Missing or foreign Koffi binary in Windows package');
  required(`app.asar.unpacked/node_modules/@koromix/koffi-win32-${targetArch}/win32_${targetArch}/koffi.node`);
} else if (koffiBinaries.length) throw new Error('Windows-only Pets binding leaked into another platform');

for (const dependency of ['node-pty', 'tree-sitter', 'tree-sitter-bash']) {
  const prebuilds = path.join(resourcesDir, 'app.asar.unpacked', 'node_modules', dependency, 'prebuilds');
  const directories = readdirSync(prebuilds, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  if (directories.length !== 1 || directories[0] !== nativeDir) {
    throw new Error(`Packaged ${dependency} prebuilds are ${directories.join(',') || '(none)'}, expected only ${nativeDir}`);
  }
}

for (const forbidden of [
  'app.asar.unpacked/node_modules/node-pty/build/Release',
  'app.asar.unpacked/node_modules/node-pty/build/Debug',
  'app.asar.unpacked/node_modules/node-pty/third_party/conpty'
]) {
  if (existsSync(path.join(resourcesDir, ...forbidden.split('/')))) {
    throw new Error(`Packaged node-pty host build leaked into target package: ${forbidden}`);
  }
}

function runExecutable(executable, args, expectedText, input) {
  const result = spawnSync(executable, args, { cwd: packageRoot, encoding: 'utf8', timeout: 15_000, input });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${executable} exited ${result.status}: ${result.stderr || result.stdout}`);
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (expectedText && !output.includes(expectedText)) throw new Error(`${executable} output did not contain ${expectedText}: ${output}`);
}

if (process.platform !== targetPlatform || process.arch !== targetArch) {
  process.stdout.write(`Packaged ${targetPlatform}-${targetArch} resources verified for ${expectedVersion}; native execution skipped on ${process.platform}-${process.arch}.\n`);
  process.exit(0);
}

runExecutable(path.join(resourcesDir, 'rg', `rg${suffix}`), ['--version'], RIPGREP.version);
if (targetPlatform === 'win32') {
  const node = path.join(resourcesDir, 'node/node.exe');
  runExecutable(node, ['-p', 'JSON.stringify({version:process.version,arch:process.arch})'], NODE_RUNTIME.version);
  const metadata = JSON.parse(readFileSync(path.join(resourcesDir, 'node/runtime.json'), 'utf8'));
  runExecutable(node, [path.join(resourcesDir, 'node/node_modules/npm/bin/npm-cli.js'), '--version'], metadata.npm);
} else {
  const node = path.join(resourcesDir, 'node/bin/node');
  runExecutable(node, ['-p', 'JSON.stringify({version:process.version,arch:process.arch})'], NODE_RUNTIME.version);
  const metadata = JSON.parse(readFileSync(path.join(resourcesDir, 'node/runtime.json'), 'utf8'));
  runExecutable(node, [path.join(resourcesDir, 'node/lib/node_modules/npm/bin/npm-cli.js'), '--version'], metadata.npm);
  for (const cli of ['npm', 'npx']) {
    runExecutable(path.join(resourcesDir, 'node/bin', cli), ['--version'], metadata.npm);
  }
}
if (targetPlatform === 'darwin') {
  const runtime = hotfixContract.runtime(JSON.parse(readFileSync(required('updater/runtime.json'), 'utf8')));
  if (runtime.platform !== 'darwin' || runtime.arch !== targetArch || runtime.baseVersion !== expectedVersion)
    throw new Error('Packaged macOS updater runtime differs from the installed base');
  runExecutable(path.join(resourcesDir, 'desktop/macos-dictation'), ['--check'], 'OneCode macOS dictation helper');
  runExecutable('/usr/bin/codesign', ['--verify', '--deep', '--strict', path.join(resourcesDir, 'cua-driver/CuaDriver.app')]);
  runExecutable(cuaExecutable, ['--version'], cuaVersion);
}
if (targetPlatform === 'linux') {
  const dictation = spawnSync('/usr/bin/python3', ['-S', path.join(resourcesDir, 'linux/dictation.py'),
    '--runtime-root', path.join(resourcesDir, 'linux/runtime'), '--check'], {
    cwd: packageRoot, encoding: 'utf8', timeout: 20_000
  });
  if (dictation.error) throw dictation.error;
  if (dictation.status !== 0) throw new Error(`Packaged Linux dictation check failed: ${dictation.stderr || dictation.stdout}`);
  const check = JSON.parse(dictation.stdout.trim().split(/\r?\n/).at(-1));
  if (check.ok !== true || check.engine !== 'pocketsphinx' || check.runtime !== 'bundled')
    throw new Error(`Packaged Linux dictation did not use its bundled recognizer: ${dictation.stdout}`);
}
runExecutable(path.join(resourcesDir, 'tunnel', `tunnel-client${suffix}`), ['--version'], TUNNEL_CLIENT.version.replace(/^v/, ''));
runExecutable(path.join(resourcesDir, 'tunnel', `cloudflared${suffix}`), ['--version']);
const probe = String.raw`
(async () => {
  const base = process.env.COS_RESOURCES_DIR;
  const sharp = require(base + '/app.asar/node_modules/sharp');
  const pty = require(base + '/app.asar/node_modules/node-pty');
  const Parser = require(base + '/app.asar/node_modules/tree-sitter');
  const Bash = require(base + '/app.asar/node_modules/tree-sitter-bash');
  const manifest = require(base + '/app.asar/package.json');
  // Resolve the JavaScript-only MCP runtime through the packaged app itself, not through this
  // checkout. A linked/foreign node_modules tree can let electron-builder include the direct
  // SDK packages while silently dropping @modelcontextprotocol/core, which only becomes visible
  // when the real main process starts and server imports core/internal. Keep that class of broken
  // package inside the packaging gate rather than discovering it after installation.
  const appRequire = require('node:module').createRequire(base + '/app.asar/package.json');
  let petFocus = null;
  if (process.platform === 'win32') {
    const koffi = appRequire('koffi');
    const user32 = koffi.load('user32.dll');
    petFocus = typeof user32.func('uintptr_t __stdcall GetForegroundWindow()')() === 'number';
  }
  for (const dependency of [
    '@modelcontextprotocol/core/internal',
    '@modelcontextprotocol/server',
    '@modelcontextprotocol/client',
    '@modelcontextprotocol/node',
    'ssh2'
  ]) appRequire(dependency);
  const relayClient = appRequire('ssh2');
  if (!appRequire.resolve('ssh2').startsWith(base + '/app.asar/') &&
      !appRequire.resolve('ssh2').replaceAll('\\', '/').includes('/app.asar/node_modules/ssh2/')) {
    throw new Error('The srv.us SSH client did not resolve from the packaged app');
  }
  if (relayClient.utils.generateKeyPairSync('ed25519').public.startsWith('ssh-ed25519 ') !== true) {
    throw new Error('The bundled SSH client could not generate a srv.us key');
  }
  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 1 } } }).png().toBuffer();
  const parser = new Parser();
  parser.setLanguage(Bash);
  const tree = parser.parse('echo packaged-tree-sitter');
  let desktop = null;
  if (process.platform === 'darwin') {
    const addon = require(base + '/desktop/macos-desktop-addon.node');
    addon.initialize(base + '/desktop/libcos-desktop.dylib');
    desktop = JSON.parse(addon.handle('{"op":"warm"}')).ready === true;
  }
  const win = process.platform === 'win32';
  const terminal = pty.spawn(win ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh', win ? ['/d', '/s', '/c', 'echo packaged-pty'] : ['-lc', 'printf packaged-pty'], {
    cols: 80, rows: 24, cwd: process.cwd(), env: process.env
  });
  let output = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('node-pty packaged spawn timed out')), 10000);
    terminal.onData((data) => { output += data; });
    terminal.onExit(({ exitCode }) => { clearTimeout(timer); exitCode === 0 ? resolve() : reject(new Error('node-pty child exited ' + exitCode)); });
  });
  process.stdout.write(JSON.stringify({ version: manifest.version, electron: process.versions.electron, mcp: true, sharp: sharp.versions.sharp, vips: sharp.versions.vips, png: png.length, pty: output.includes('packaged-pty'), tree: tree.rootNode.type, desktop, petFocus }) + '\n');
  process.exit(0);
})().catch((error) => process.stderr.write(String(error?.stack || error) + '\n', () => process.exit(1)));`;

const result = spawnSync(appExecutable, ['-e', probe], {
  cwd: packageRoot,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', COS_RESOURCES_DIR: resourcesDir },
  encoding: 'utf8',
  timeout: 30_000
});
if (result.error) throw result.error;
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.status !== 0) process.exit(result.status ?? 1);
const runtime = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
if (runtime.version !== expectedVersion || runtime.electron !== expectedElectronVersion || runtime.mcp !== true || !runtime.sharp || !runtime.vips || runtime.png <= 0 || !runtime.pty || runtime.tree !== 'program' || (targetPlatform === 'darwin' && runtime.desktop !== true) || (targetPlatform === 'win32' && runtime.petFocus !== true)) {
  throw new Error(`Packaged native runtime probe failed: ${JSON.stringify(runtime)}`);
}
process.stdout.write(`Packaged ${targetPlatform}-${targetArch} resources and native runtimes verified for ${expectedVersion}.\n`);

