import { z } from 'zod';

export const userRequestInputSchema = z.object({
  purpose: z.string().trim().min(1).max(300),
  command: z.string().min(1).max(8192).optional(),
  workdir: z.string().min(1).max(4096).optional(),
  expected: z.array(z.string().trim().min(1).max(500)).max(10).optional(),
  constraints: z.string().trim().max(300).optional()
}).strict();

export const userRequestAnswerSchema = z.enum(['done', 'skipped']);
export const windowsElevationInputSchema = userRequestInputSchema.pick({ purpose: true, workdir: true }).extend({
  command: z.string().min(1).max(8192).refine(command => command.trim().length > 0, 'Enter a PowerShell command.')
});
export const elevationStateSchema = z.enum(['requested', 'started', 'declined', 'failed', 'unconfirmed']);
export type ElevationState = z.infer<typeof elevationStateSchema>;
export const userRequestSchema = userRequestInputSchema.omit({ workdir: true }).extend({
  id: z.string().uuid(),
  folder: z.string().max(32768).optional(),
  state: z.enum(['open', 'done', 'skipped']),
  createdAt: z.number().int().nonnegative(),
  answeredAt: z.number().int().nonnegative().optional(),
  elevation: z.object({ conversationId: z.string().min(1).max(256), turnId: z.string().min(1).max(256),
    state: elevationStateSchema }).strict().optional()
}).strict();
export type UserRequest = z.infer<typeof userRequestSchema>;
export const userRequestsFileSchema = z.array(userRequestSchema).max(60);
export type UserRequestAnswer = z.infer<typeof userRequestAnswerSchema>;

export const ELEVATION_STATUS_TEXT: Record<ElevationState, string> = {
  requested: 'Windows approval requested. Review the UAC prompt on the PC.',
  started: 'Windows started the elevated process. Check the command’s result before continuing.',
  declined: 'Windows elevation was declined.',
  failed: 'Windows could not start the elevated process.',
  unconfirmed: 'Windows did not confirm whether the process started. Check the PC before retrying.'
};
