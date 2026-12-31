import { z } from 'zod';
import { currentCaller } from './call-context.js';
import { fail, failIdentity, guard, ok, resolveCwd, type SurfaceRegistrar } from './kernel.js';
import { toolDeclaration } from './tool-declarations.js';
import { fileUserRequest, getSession, readSessionUserRequests, settleUserElevation } from '../session/store.js';
import { ELEVATION_STATUS_TEXT, userRequestInputSchema, windowsElevationInputSchema } from '../../shared/user-requests.js';
import { evaluateCommandAllowlist } from '../../shared/command-allowlist.js';
import { effectiveCapabilities, getConfig } from '../config.js';
import { launchWindowsElevation } from '../windows-elevation.js';
import { isChatBlocked } from '../session/blocked-chats.js';
import { strayVirtualPath } from '../sandbox.js';

export function registerUserRequestTools(reg: SurfaceRegistrar): void {
  reg.register('ask_user_to_run', toolDeclaration('ask_user_to_run', () => ({
    title: 'Hand a step to the user',
    description: 'Record a step that needs the person, such as signing in, connecting hardware, or running a command in their own terminal. Include the exact command and expected result where applicable. The app only shows the step. Never use this to bypass a refusal, safety decision or permission. Check the person’s answer with user_request_status before relying on it.',
    inputSchema: userRequestInputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  })), ({ workdir, ...request }) => guard('ask_user_to_run', async () => {
    if (!reg.sessionToolsLive) return reg.featureDisabled('Session recording', 'Settings → Chat');
    const caller = currentCaller();
    if (!caller.sessionId || !caller.conversationId) return failIdentity('An exact chat is required to record the step.');
    if (request.command && Buffer.byteLength(request.command, 'utf8') > 8192) return fail('The command exceeds 8 KB.');
    if (request.command && !reg.caps.command) return fail('Command steps require the Run programs capability.');
    const folder = (workdir || request.command) ? (await resolveCwd(reg.ctx, workdir)).real : undefined;
    const step = await fileUserRequest(caller.sessionId, caller.conversationId, { ...request, folder });
    return step ? ok(`Step ${step.id} is waiting for the person. The app displays it for them to complete. Check user_request_status before continuing dependent work.`)
      : fail('The chat changed or has too many open steps.');
  }));
  if (process.platform === 'win32' && reg.exposedCaps.command) {
    reg.register('request_windows_elevation', toolDeclaration('request_windows_elevation', () => ({
      title: 'Request Windows administrator approval',
      description: 'Launch the native Windows UAC prompt for an authorized administrator action. Provide the exact PowerShell command to run after Windows approval, without your own RunAs wrapper. Calling this tool opens the native prompt immediately. Windows alone handles approval. The returned step ID tracks launch, dismissal and uncertain delivery. A successful launch does not confirm command completion. Never repeat a declined or uncertain launch automatically.',
      inputSchema: windowsElevationInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    })), ({ command, purpose, workdir }) => reg.guarded('command', 'request_windows_elevation', async () => {
      if (!reg.sessionToolsLive) return reg.featureDisabled('Session recording', 'Settings → Chat');
      const { sessionId, conversationId } = currentCaller();
      if (!sessionId || !conversationId) return failIdentity('An exact active chat is required to request Windows approval.');
      const session = await getSession(sessionId), turnId = session?.activeTurnId;
      if (session?.conversationId !== conversationId || !turnId || isChatBlocked(conversationId))
        return failIdentity('An exact active turn is required to request Windows approval.');
      if (Buffer.byteLength(command, 'utf8') > 8192) return fail('The PowerShell command exceeds 8 KB.');
      const virtualPath = strayVirtualPath(command, reg.ctx.roots);
      if (virtualPath) return fail(`INVALID_COMMAND_PATH: ${virtualPath} is an app virtual path. Use an approved workdir and a relative path, or use the native path.`);
      const allowed = () => {
        const config = getConfig();
        return effectiveCapabilities(config).command && evaluateCommandAllowlist(config.commandAllowlist, [command], 'powershell').allowed &&
          !isChatBlocked(conversationId);
      };
      if (!allowed()) return fail('The current command policy does not allow this PowerShell command. No UAC prompt was opened.');
      const directory = await resolveCwd(reg.ctx, workdir);
      const folder = directory.real;
      let created = false;
      const step = await fileUserRequest(sessionId, conversationId, { command, purpose, folder,
        elevation: { turnId, conversationId, state: 'requested' } }, () => { created = true; });
      if (!step) return fail('This turn cannot start another Windows approval request. Check the current card and chat.');
      if (created) {
        void (async () => {
          const currentDirectory = await resolveCwd({ ...reg.ctx, roots: getConfig().roots }, directory.virtual);
          const latest = await getSession(sessionId);
          const state = currentDirectory.real === folder && latest?.conversationId === conversationId && latest.activeTurnId === turnId && allowed()
            ? await launchWindowsElevation(command, folder) : 'failed';
          await settleUserElevation(sessionId, step.id, state);
        })().catch(() => { void settleUserElevation(sessionId, step.id, 'unconfirmed').catch(() => undefined); });
      }
      return ok(`Step ${step.id}: ${ELEVATION_STATUS_TEXT[step.elevation!.state]} Check user_request_status before dependent work.`);
    }));
  }
  reg.register('user_request_status', toolDeclaration('user_request_status', () => ({
    title: 'Check a step for the user',
    description: 'Check whether the person has marked a step in the current chat done or skipped.',
    inputSchema: z.object({ id: z.string().uuid() }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  })), ({ id }) => guard('user_request_status', async () => {
    if (!reg.sessionToolsLive) return reg.featureDisabled('Session recording', 'Settings → Chat');
    const caller = currentCaller();
    if (!caller.sessionId || !caller.conversationId) return failIdentity('An exact chat is required to check the step.');
    const step = (await readSessionUserRequests(caller.sessionId)).find(row => row.id === id);
    return step ? ok(`Step ${id}: ${step.state}. ${step.elevation ? ELEVATION_STATUS_TEXT[step.elevation.state] + ' ' : ''}A user answer is a report from the person; verify the result before relying on it.`)
      : fail('This step does not belong to the current chat.');
  }));
}
