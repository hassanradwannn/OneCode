import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile, rename, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import agent from '../acp/agent.mjs?raw';
import runtime from '../acp/runtime.mjs?raw';
import stdio from '../acp/stdio.mjs?raw';
import { getConfig } from './config.js';
import { stablePluginNodeRuntime } from './plugins/node-runtime.js';
import { controlApiPort } from './control-api.js';
import { acpClients } from './acp-clients.js';

/** Materialize the bundled adapter outside ASAR, with a stable path even on AppImage.
 * No token is exported: the trusted local IDE process reads the private ACP-only
 * credential and endpoint. Content-addressing avoids overwriting active agents.
 */
export async function createAcpConfiguration(profile: string, provider: string, clientId?: string): Promise<string> {
  if (clientId && !(await acpClients()).some(client => client.id === clientId)) throw new Error('This ACP pairing was revoked.');
  const enabled = () => {
    const config = getConfig();
    return config.controlApi.enabled && config.controlApi.allowActions && config.controlApi.acpEnabled === true && config.sessions.record && controlApiPort() !== null;
  };
  if (!enabled()) throw new Error('Enable Local control API, Allow actions, ACP and session recording first.');
  const root = path.join(profile, 'acp-preview');
  const node = await stablePluginNodeRuntime(path.join(root, 'runtime', 'generation'));
  if (!node) throw new Error('The packaged Node runtime is unavailable. Use an installed OneCode preview build.');
  const files = { 'agent.mjs': agent, 'runtime.mjs': runtime, 'stdio.mjs': stdio,
    'launch.mjs': "import { main } from './stdio.mjs';\nawait main();\n" };
  const digest = createHash('sha256').update(JSON.stringify(files)).digest('hex');
  const target = path.join(root, digest);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = path.join(root, '.stage-' + randomUUID());
  await mkdir(stage, { mode: 0o700 });
  try {
    for (const [name, source] of Object.entries(files)) await writeFile(path.join(stage, name), source, { mode: 0o600, flag: 'wx' });
    try { await rename(stage, target); } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
    for (const [name, source] of Object.entries(files)) {
      if (await readFile(path.join(target, name), 'utf8') !== source) throw new Error('ACP adapter files do not match the bundled version.');
    }
  } finally { await rm(stage, { recursive: true, force: true }); }
  if (!enabled()) throw new Error('ACP was disabled during configuration.');
  return JSON.stringify({ agent_servers: { OneCode: { command: node.node, args: [path.join(target, 'launch.mjs')],
    env: { ONECODE_CONTROL_DIR: path.join(profile, 'control-api'), ONECODE_ACP_PROVIDER: provider,
      ...(clientId ? { ONECODE_ACP_CLIENT: clientId } : {}) } } } }, null, 2);
}

// Serialize exports so changing the provider and immediately opening/copying
// cannot leave a stale selection on disk. The file contains only launch metadata.
let exportQueue: Promise<unknown> = Promise.resolve();
export function saveAcpConfiguration(profile: string, provider: string, clientId?: string): Promise<{ file: string; json: string }> {
  const work = exportQueue.then(async () => {
    const json = await createAcpConfiguration(profile, provider, clientId);
    const file = path.join(profile, 'acp-preview', clientId ? 'acp-' + clientId + '.json' : 'acp.json');
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, json + '\n', { mode: 0o600, flag: 'wx' });
      await rename(temp, file);
    } finally { await rm(temp, { force: true }); }
    return { file, json };
  });
  exportQueue = work.catch(() => undefined);
  return work;
}
