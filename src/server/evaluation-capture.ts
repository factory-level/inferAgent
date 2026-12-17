const memoryTools = new Set(['manage_personal_context', 'memory', 'nod']);
const privateResults = new Set(['sign_in', 'manage_personal_context', 'memory']);
const typedBrowserActions = new Set(['fill', 'type', 'accept_dialog']);
const omitted = '[private content omitted]';

export function redactEvaluationPayload(
  kind: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const name = typeof payload.name === 'string' ? payload.name : undefined;
  if (!name) return payload;
  if (kind === 'tool.requested' || kind === 'approval.requested') {
    const args = payload.arguments as { action?: unknown } | null | undefined;
    const action = String(args?.action);
    if (name === 'sign_in' || (memoryTools.has(name) && action.startsWith('memory_')))
      return { ...payload, arguments: { action: args?.action ?? null, args: omitted } };
    if (name === 'browser' && typedBrowserActions.has(action) && args && typeof args === 'object')
      return { ...payload, arguments: { ...args, text: omitted } };
  }
  if (kind === 'tool.result' && privateResults.has(name)) return { ...payload, result: omitted };
  return payload;
}
