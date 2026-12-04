import { z } from 'zod';

export const userRequestInputSchema = z.object({
  purpose: z.string().trim().min(1).max(300),
  command: z.string().min(1).max(8192).optional(),
  workdir: z.string().min(1).max(4096).optional(),
  expected: z.array(z.string().trim().min(1).max(500)).max(10).optional(),
  constraints: z.string().trim().max(300).optional()
}).strict();

export const userRequestAnswerSchema = z.enum(['done', 'skipped']);
export const userRequestSchema = userRequestInputSchema.omit({ workdir: true }).extend({
  id: z.string().uuid(),
  folder: z.string().max(32768).optional(),
  state: z.enum(['open', 'done', 'skipped']),
  createdAt: z.number().int().nonnegative(),
  answeredAt: z.number().int().nonnegative().optional()
}).strict();
export type UserRequest = z.infer<typeof userRequestSchema>;
export const userRequestsFileSchema = z.array(userRequestSchema).max(60);
export type UserRequestAnswer = z.infer<typeof userRequestAnswerSchema>;
