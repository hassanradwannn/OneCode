import { z } from 'zod';
import { currentCaller } from './call-context.js';
import { fail, failIdentity, guard, ok, resolveCwd, type SurfaceRegistrar } from './kernel.js';
import { toolDeclaration } from './tool-declarations.js';
import { fileUserRequest, readSessionUserRequests } from '../session/store.js';
import { userRequestInputSchema } from '../../shared/user-requests.js';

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
    return step ? ok(`Step ${id}: ${step.state}. A user answer is a report from the person; verify the result before relying on it.`)
      : fail('This step does not belong to the current chat.');
  }));
}
