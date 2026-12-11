/** Short, provider-neutral rules. Discovery is metadata, never a request to exercise tools. */
export const TOOL_USE_GUIDANCE = 'Answer directly when supplied information or images suffice. Tool inventories are metadata, not execution requests. Discover only relevant missing tools; inspect exact schemas. Pass objects, not JSON strings. Correct specific rejects once; stop stalled work. Respect permissions; never replay uncertain actions.';

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

type ToolWorkResult = { isError?: boolean; structuredContent?: Record<string, unknown> };

/** The local executor already classified this outcome. Printed stderr and exit codes alone do not prove failure. */
export function toolWorkFailed(name: string, result: ToolWorkResult): boolean {
  return result.isError === true || ((name === 'exec_command' || name === 'write_stdin') &&
    result.structuredContent?.process_status === 'process_failed');
}

/** Repair only the known plugin bridge serialization mistake. No schema coercion,
 * routing-field extraction, tool-name substitution or permission changes. */
export function normalizeCoreToolArguments(name: unknown, value: unknown): unknown {
  if (name !== 'plugins' || !record(value) || value.action !== 'call' ||
      typeof value.arguments !== 'string' || value.arguments.length > 1024 * 1024) return value;
  try {
    const parsed: unknown = JSON.parse(value.arguments);
    if (!record(parsed) || Object.hasOwn(parsed, '__proto__') ||
        Object.hasOwn(parsed, 'constructor') || Object.hasOwn(parsed, 'prototype')) return value;
    return { ...value, arguments: parsed };
  } catch { return value; }
}

/** Narrow, whole-request inventory intent. Never intercept a request that
 * includes additional work or infer authorization from a tool name. */
export function toolInventoryOnly(text: string): boolean {
  return /^(?:test[, :]+)?(?:what|which) tools (?:do (?:you|u) (?:see|have|have access to)|are available(?: to you)?|can (?:you|u) use)[?!.]*$/i.test(text.trim());
}

/** Count completed inference rounds, not parallel calls. Real successes reset
 * the counter; a legitimate long task is not limited by its total tool count. */
export class FailedToolRounds {
  private consecutive = 0;
  private discovery = new Map<string, string>();
  /** Identical successful metadata is not new progress. Do not suppress or
   * rewrite the actual result; changed metadata and pages are new evidence. */
  usefulResult(name: string, args: unknown, result: ToolWorkResult & { content: unknown }): boolean {
    if (toolWorkFailed(name, result)) return false;
    if (name !== 'plugins' || !record(args) || !['list', 'schema', 'installed'].includes(String(args.action))) return true;
    const key = JSON.stringify([args.action, args.name ?? null, args.query ?? null, args.cursor ?? null]);
    const value = JSON.stringify(result.content);
    const changed = this.discovery.get(key) !== value;
    if (this.discovery.size >= 128 && !this.discovery.has(key)) this.discovery.delete(this.discovery.keys().next().value!);
    this.discovery.set(key, value);
    return changed;
  }
  observe(allFailed: boolean): { guidance: string; stalled: boolean } {
    this.consecutive = allFailed ? this.consecutive + 1 : 0;
    return {
      guidance: this.consecutive === 2 || this.consecutive === 4
        ? '\nOneCode: consecutive tool rounds made no progress. Inspect the exact schema and correct the relevant call, or answer with the verified blocker. Do not repeat unchanged discovery, probe unrelated tools or retry uncertain actions.'
        : '',
      stalled: this.consecutive >= 6
    };
  }
}
