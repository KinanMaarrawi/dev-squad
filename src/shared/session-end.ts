import type { SessionSnapshot } from './protocol.js';

/** Answer to POST /session/end. When `ending` is false, nothing was stopped. */
export interface SessionEndResult {
  ending: boolean;
  blockers: string[];
}

/** What ending the session now would interrupt or discard, in words for the user. */
export function findUnfinishedWork(
  snap: Pick<SessionSnapshot, 'agents' | 'queuedPrompts'>,
): string[] {
  const blockers: string[] = [];
  for (const id of ['claude', 'gemini'] as const) {
    const agent = snap.agents[id];
    const name = agent.profile?.displayName ?? id;
    if (agent.status === 'busy') blockers.push(`${name} is working`);
    if (agent.status === 'waiting') blockers.push(`${name} is waiting for your answer`);
  }
  const queued = snap.queuedPrompts?.length ?? 0;
  if (queued > 0) blockers.push(queued === 1 ? '1 prompt is queued' : `${queued} prompts are queued`);
  return blockers;
}
