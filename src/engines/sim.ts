import path from 'node:path';
import { shellQuote } from '../shared/shell.js';
import type { EngineAdapter } from './types.js';

export const simEngine: EngineAdapter = {
  id: 'sim',
  label: 'Simulator',
  buildCommand: (ctx) =>
    [
      shellQuote(ctx.nodeBin),
      shellQuote(path.join(ctx.distRoot, 'cli', 'index.js')),
      '_sim',
      '--agent',
      ctx.agent,
      '--session-id',
      shellQuote(ctx.sessionId),
    ].join(' '),
};
