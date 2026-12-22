export type CommandSurface = 'cockpit' | 'web';

export interface CommandSpec {
  name: string;
  aliases: string[];
  args: string;
  description: string;
  surfaces: CommandSurface[];
}

const BOTH: CommandSurface[] = ['cockpit', 'web'];
const COCKPIT: CommandSurface[] = ['cockpit'];

/** Single source of truth for help, completion and highlighting on every surface. */
export const COMMANDS: CommandSpec[] = [
  { name: 'split', aliases: [], args: '<goal>', description: 'Build a feature in parallel: Core + Surface', surfaces: BOTH },
  { name: 'duel', aliases: ['debate'], args: '<topic>', description: 'Two independent positions, then cross-examination', surfaces: BOTH },
  { name: 'review', aliases: [], args: '[@agent] [git ref]', description: 'Read-only review of the current changes', surfaces: BOTH },
  { name: 'baton', aliases: ['handoff'], args: '[@claude|@gemini] [note]', description: 'Hand all work and file claims to one agent', surfaces: BOTH },
  { name: 'queue', aliases: [], args: '[send|cancel] [#]', description: 'Show, send or cancel prompts waiting for a busy agent', surfaces: BOTH },
  { name: 'msg', aliases: ['last'], args: '[#]', description: 'Read a full message from the feed', surfaces: COCKPIT },
  { name: 'board', aliases: [], args: '[# | Title :: Detail]', description: 'Read or add Blackboard items', surfaces: BOTH },
  { name: 'pause', aliases: [], args: '', description: 'Pause automatic delivery between agents', surfaces: BOTH },
  { name: 'resume', aliases: [], args: '', description: 'Resume automatic delivery and reset hops', surfaces: BOTH },
  { name: 'hops', aliases: [], args: '<1-50|reset>', description: 'Set or reset the relay hop limit', surfaces: BOTH },
  { name: 'conserve', aliases: ['shield'], args: '[on|off]', description: 'Wake Claude only for reviews and your own prompts', surfaces: BOTH },
  { name: 'idle', aliases: ['reset'], args: '[claude|gemini|both]', description: 'Mark a stuck agent as idle', surfaces: BOTH },
  { name: 'radar', aliases: [], args: '', description: 'Rescan git for overlapping edits', surfaces: BOTH },
  { name: 'status', aliases: [], args: '', description: 'Summarise both agents', surfaces: BOTH },
  { name: 'web', aliases: [], args: '', description: 'Open the web dashboard with a fresh sign-in link', surfaces: COCKPIT },
  { name: 'focus', aliases: [], args: '<claude|gemini>', description: 'Move to an agent pane', surfaces: COCKPIT },
  { name: 'help', aliases: ['?'], args: '', description: 'List commands', surfaces: BOTH },
  { name: 'detach', aliases: [], args: '', description: 'Leave the agents running; `dev-squad attach` returns', surfaces: COCKPIT },
  { name: 'exit', aliases: ['quit', 'q'], args: '[now]', description: 'End the session; asks first if work is unfinished', surfaces: BOTH },
];

export function findCommand(name: string): CommandSpec | undefined {
  const wanted = name.replace(/^\//, '').toLowerCase();
  return COMMANDS.find((c) => c.name === wanted || c.aliases.includes(wanted));
}

/** Commands whose name starts with what was typed so far, for completion. */
export function completeCommand(prefix: string, surface?: CommandSurface): CommandSpec[] {
  const typed = prefix.replace(/^\//, '').toLowerCase();
  return COMMANDS.filter(
    (c) => c.name.startsWith(typed) && (!surface || c.surfaces.includes(surface)),
  );
}

export type InputTokenKind =
  | 'command'
  | 'unknown-command'
  | 'target'
  | 'arg'
  | 'path'
  | 'text';

export interface InputToken {
  text: string;
  kind: InputTokenKind;
}

const TARGET = /^@(both|all|claude|alpha|gemini|agy|omega)$/i;
const TARGET_COMMANDS = new Set(['review', 'baton']);

const FILE_NAME =
  /^[\w.@-]*\w\.(?:[cm]?[jt]sx?|json|md|py|go|rs|rb|java|css|html|sh|ya?ml|toml|sql|txt)$/i;
const TOP_FOLDERS = /^(?:src|lib|tests?|scripts?|docs?|apps?|packages|dist|bin|public)$/;

/** Conservative on purpose: "and/or" and "2/4" are prose. */
function looksLikePath(word: string): boolean {
  const bare = word.replace(/^[`'"(]+|[`'"),.;:!?]+$/g, '').replace(/:\d+(?::\d+)?$/, '');
  if (!bare.includes('/')) return FILE_NAME.test(bare);
  if (!/^[\w.@~*[\]/-]+$/.test(bare)) return false;
  const parts = bare.split('/');
  return (
    /^(?:~|\.{1,2})?\//.test(bare) ||
    FILE_NAME.test(parts.at(-1)!) ||
    TOP_FOLDERS.test(parts[0]!) ||
    (parts.length > 2 && !parts.every((p) => /^\d*$/.test(p)))
  );
}

/** Splits input for highlighting. The joined token texts always equal the input. */
export function tokenizeInput(raw: string): InputToken[] {
  const tokens: InputToken[] = [];
  const push = (text: string, kind: InputTokenKind): void => {
    const last = tokens[tokens.length - 1];
    if (last && last.kind === kind && (kind === 'text' || kind === 'arg')) last.text += text;
    else tokens.push({ text, kind });
  };

  let command: CommandSpec | undefined;
  let wordIndex = 0;
  for (const part of raw.match(/\s+|\S+/g) ?? []) {
    const rest: InputTokenKind = command ? 'arg' : 'text';
    if (/^\s/.test(part)) {
      push(part, rest);
      continue;
    }
    if (wordIndex === 0 && part.startsWith('/')) {
      command = findCommand(part);
      // Still being typed: do not flag a valid prefix as a mistake.
      const typing = raw.trimStart() === part && completeCommand(part).length > 0;
      push(part, command || typing ? 'command' : 'unknown-command');
    } else if (
      TARGET.test(part) &&
      (wordIndex === 0 || (wordIndex === 1 && command && TARGET_COMMANDS.has(command.name)))
    ) {
      push(part, 'target');
    } else {
      push(part, looksLikePath(part) ? 'path' : rest);
    }
    wordIndex++;
  }
  return tokens;
}
