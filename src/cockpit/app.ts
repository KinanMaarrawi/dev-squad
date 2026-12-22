import http from 'node:http';
import readline from 'node:readline';
import { brokerRequest } from '../broker/server.js';
import { completeCommand } from '../shared/commands.js';
import type {
  AgentId,
  DispatchResult,
  DispatchTarget,
  SessionSnapshot,
} from '../shared/protocol.js';
import { handleCockpitInput } from './commands.js';
import {
  renderCockpitFrame,
  type CockpitReaderState,
} from './render.js';

export interface CockpitAppOptions {
  socketPath: string;
  dispatchPrompt: (target: DispatchTarget, text: string) => Promise<DispatchResult>;
  focusPane?: (target: AgentId | 'cockpit') => boolean;
  detach?: () => boolean;
  onQuit: () => Promise<void> | void;
}

const QUIT_CONFIRM_MS = 2_000;

const TARGET_CYCLE: DispatchTarget[] = ['both', 'claude', 'gemini'];

function cpArray(s: string): string[] {
  return Array.from(s);
}

/**
 * Deletes one word backward from `cursorIndex` (in code points), stopping cleanly at spaces and
 * path/punctuation boundaries (`/`, `.`, `-`, `:`) like modern code editors.
 */
export function deleteWordBackward(
  buffer: string,
  cursorIndex: number,
): { buffer: string; cursorIndex: number } {
  const chars = cpArray(buffer);
  const pos = Math.max(0, Math.min(cursorIndex, chars.length));
  if (pos === 0) return { buffer, cursorIndex: 0 };

  let i = pos;
  while (i > 0 && /\s/.test(chars[i - 1]!)) i--;
  if (i > 0) {
    const isWord = /[\p{L}\p{N}_]/u.test(chars[i - 1]!);
    while (
      i > 0 &&
      !/\s/.test(chars[i - 1]!) &&
      /[\p{L}\p{N}_]/u.test(chars[i - 1]!) === isWord
    ) {
      i--;
    }
  }

  return {
    buffer: [...chars.slice(0, i), ...chars.slice(pos)].join(''),
    cursorIndex: i,
  };
}

export function deleteWordForward(
  buffer: string,
  cursorIndex: number,
): { buffer: string; cursorIndex: number } {
  const chars = cpArray(buffer);
  const pos = Math.max(0, Math.min(cursorIndex, chars.length));
  if (pos >= chars.length) return { buffer, cursorIndex: chars.length };

  let i = pos;
  while (i < chars.length && /\s/.test(chars[i]!)) i++;
  if (i < chars.length) {
    const isWord = /[\p{L}\p{N}_]/u.test(chars[i]!);
    while (
      i < chars.length &&
      !/\s/.test(chars[i]!) &&
      /[\p{L}\p{N}_]/u.test(chars[i]!) === isWord
    ) {
      i++;
    }
  }

  return {
    buffer: [...chars.slice(0, pos), ...chars.slice(i)].join(''),
    cursorIndex: pos,
  };
}

export function moveWordBackward(buffer: string, cursorIndex: number): number {
  return deleteWordBackward(buffer, cursorIndex).cursorIndex;
}

export function moveWordForward(buffer: string, cursorIndex: number): number {
  const chars = cpArray(buffer);
  const pos = Math.max(0, Math.min(cursorIndex, chars.length));
  let i = pos;
  while (i < chars.length && /\s/.test(chars[i]!)) i++;
  if (i < chars.length) {
    const isWord = /[\p{L}\p{N}_]/u.test(chars[i]!);
    while (
      i < chars.length &&
      !/\s/.test(chars[i]!) &&
      /[\p{L}\p{N}_]/u.test(chars[i]!) === isWord
    ) {
      i++;
    }
  }
  return i;
}

// All terminal sequences emitted for Ctrl+Backspace / Alt+Backspace across VTE, Kitty, WezTerm, Ghostty, xterm, iTerm2 & tmux
const BACKWARD_WORD_CSI = new Set([
  '\x1b[127;5u',
  '\x1b[8;5u',
  '\x1b[127;3u',
  '\x1b[8;3u',
  '\x1b[27;5;127~',
  '\x1b[27;5;8~',
  '\x1b[27;3;127~',
  '\x1b[27;3;8~',
]);

const SINGLE_BACKSPACE_CSI = new Set(['\x1b[127;1u', '\x1b[8;1u', '\x1b[27;1;127~']);
const FORWARD_WORD_CSI = new Set(['\x1b[3;5~', '\x1b[3;3~']);
const WORD_LEFT_CSI = new Set(['\x1b[1;5D', '\x1b[5D', '\x1b[1;3D', '\x1b[3D']);
const WORD_RIGHT_CSI = new Set(['\x1b[1;5C', '\x1b[5C', '\x1b[1;3C', '\x1b[3C']);

/** Shift, Alt or Ctrl with Enter, in both encodings terminals use. */
const NEWLINE_CSI = new Set([2, 3, 5].flatMap((mod) => [`\x1b[13;${mod}u`, `\x1b[27;${mod};13~`]));

/** Start and end of the line that holds `pos`, in code points. */
function lineBounds(chars: string[], pos: number): { start: number; end: number } {
  const start = pos === 0 ? 0 : chars.lastIndexOf('\n', pos - 1) + 1;
  const end = chars.indexOf('\n', pos);
  return { start, end: end === -1 ? chars.length : end };
}

/** Moves the cursor one line up or down, or returns null when there is no such line. */
export function moveCursorLine(buffer: string, cursorIndex: number, step: -1 | 1): number | null {
  const chars = cpArray(buffer);
  const here = lineBounds(chars, cursorIndex);
  if (step === -1 ? here.start === 0 : here.end === chars.length) return null;
  const target = lineBounds(chars, step === -1 ? here.start - 1 : here.end + 1);
  return Math.min(target.start + (cursorIndex - here.start), target.end);
}

export interface CockpitEditorState {
  target: DispatchTarget;
  inputBuffer: string;
  cursorIndex: number;
  scrollOffset: number;
  statusFlash: string;
  reader?: CockpitReaderState;
  history: string[];
  historyCursor: number;
  inBracketedPaste: boolean;
  pasteAccumulator: string;
  tabPrefix: string;
  tabCycleIndex: number;
  /** Until when a second Ctrl+C or Ctrl+D counts as confirmation. */
  quitArmedUntil: number;
}

export function createInitialEditorState(hasWeb: boolean): CockpitEditorState {
  return {
    target: 'both',
    inputBuffer: '',
    cursorIndex: 0,
    scrollOffset: 0,
    statusFlash: hasWeb
      ? 'Squad ready · Type /web for a dashboard sign-in link · /help for commands'
      : 'Squad ready · Tab completes /commands or cycles target · /help',
    history: [],
    historyCursor: 0,
    inBracketedPaste: false,
    pasteAccumulator: '',
    tabPrefix: '',
    tabCycleIndex: 0,
    quitArmedUntil: 0,
  };
}

export function applyRawKeystrokeChunk(
  ed: CockpitEditorState,
  data: string,
  callbacks: {
    onSubmit: (line: string) => void;
    onQuit: () => void;
    pageRows?: number;
  },
): { needsPaint: boolean; quitting: boolean } {
  const pageStep = Math.max(4, (callbacks.pageRows ?? 14) - 5);
  let idx = 0;
  let needsPaint = false;
  let sawCr = false;

  const resetTabCompletion = (): void => {
    ed.tabPrefix = '';
    ed.tabCycleIndex = 0;
  };

  const confirmQuit = (key: string): boolean => {
    if (Date.now() < ed.quitArmedUntil) {
      ed.quitArmedUntil = 0;
      return true;
    }
    ed.quitArmedUntil = Date.now() + QUIT_CONFIRM_MS;
    ed.statusFlash = `Press ${key} again to end the session · /detach leaves it running`;
    needsPaint = true;
    return false;
  };

  const insertAtCursor = (text: string): void => {
    if (!text) return;
    const chars = cpArray(ed.inputBuffer);
    const ins = cpArray(text);
    const pos = Math.max(0, Math.min(ed.cursorIndex, chars.length));
    ed.inputBuffer = [
      ...chars.slice(0, pos),
      ...ins,
      ...chars.slice(pos),
    ].join('');
    ed.cursorIndex = pos + ins.length;
    resetTabCompletion();
  };

  while (idx < data.length) {
    // Full-pane Scrollable Reader Modal keybindings (Esc / q closes; arrows / PgUp / PgDn scroll)
    if (ed.reader && !ed.inBracketedPaste) {
      if (data[idx] === '\x1b') {
        if (data[idx + 1] === '[') {
          let seqEnd = idx + 2;
          while (
            seqEnd < data.length &&
            data.charCodeAt(seqEnd) >= 0x20 &&
            data.charCodeAt(seqEnd) <= 0x3f
          ) {
            seqEnd++;
          }
          const seq =
            seqEnd < data.length ? data.slice(idx, seqEnd + 1) : data.slice(idx);
          idx = seqEnd < data.length ? seqEnd + 1 : data.length;

          if (seq === '\x1b[A' || seq.startsWith('\x1b[<64;')) {
            ed.reader.scrollTop = Math.max(0, ed.reader.scrollTop - 1);
            needsPaint = true;
          } else if (seq === '\x1b[B' || seq.startsWith('\x1b[<65;')) {
            ed.reader.scrollTop += 1;
            needsPaint = true;
          } else if (seq === '\x1b[5~') {
            ed.reader.scrollTop = Math.max(0, ed.reader.scrollTop - pageStep);
            needsPaint = true;
          } else if (seq === '\x1b[6~') {
            ed.reader.scrollTop += pageStep;
            needsPaint = true;
          } else if (seq === '\x1b[H' || seq === '\x1b[1~') {
            ed.reader.scrollTop = 0;
            needsPaint = true;
          } else if (seq === '\x1b[F' || seq === '\x1b[4~') {
            ed.reader.scrollTop = 999_999;
            needsPaint = true;
          } else if (seq === '\x1b[27u' || seq === '\x1b[27;1;27~') {
            ed.reader = undefined;
            needsPaint = true;
          }
          continue;
        }
        // Standalone Esc closes the Reader
        ed.reader = undefined;
        needsPaint = true;
        idx++;
        continue;
      }

      const rch = data[idx]!;
      if (rch === 'q' || rch === 'Q' || rch === '\x03') {
        ed.reader = undefined;
        needsPaint = true;
      } else if (rch === 'j' || rch === '\r' || rch === '\n') {
        ed.reader.scrollTop += 1;
        needsPaint = true;
      } else if (rch === 'k') {
        ed.reader.scrollTop = Math.max(0, ed.reader.scrollTop - 1);
        needsPaint = true;
      } else if (rch === ' ') {
        ed.reader.scrollTop += pageStep;
        needsPaint = true;
      } else if (rch === 'g') {
        ed.reader.scrollTop = 0;
        needsPaint = true;
      } else if (rch === 'G') {
        ed.reader.scrollTop = 999_999;
        needsPaint = true;
      }
      idx++;
      continue;
    }

    // Bracketed paste mode
    if (ed.inBracketedPaste) {
      const endMarker = data.indexOf('\x1b[201~', idx);
      if (endMarker === -1) {
        ed.pasteAccumulator += data.slice(idx);
        break;
      }
      ed.pasteAccumulator += data.slice(idx, endMarker);
      // eslint-disable-next-line no-control-regex
      const cleaned = ed.pasteAccumulator
        .replace(/\r\n?/g, '\n')
        .replace(/\t/g, '  ')
        .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
      insertAtCursor(cleaned);
      ed.pasteAccumulator = '';
      ed.inBracketedPaste = false;
      needsPaint = true;
      idx = endMarker + '\x1b[201~'.length;
      continue;
    }

    if (data.startsWith('\x1b[200~', idx)) {
      ed.inBracketedPaste = true;
      ed.pasteAccumulator = '';
      idx += '\x1b[200~'.length;
      continue;
    }

    // Escape sequences (CSI / SS3 / Meta+key)
    if (data[idx] === '\x1b') {
      const next = data[idx + 1];

      // Alt+Backspace / Meta+Backspace (\x1b\x7f or \x1b\x08) -> delete previous word
      if (next === '\x7f' || next === '\x08') {
        const res = deleteWordBackward(ed.inputBuffer, ed.cursorIndex);
        ed.inputBuffer = res.buffer;
        ed.cursorIndex = res.cursorIndex;
        resetTabCompletion();
        needsPaint = true;
        idx += 2;
        continue;
      }

      // Alt+Enter -> line break
      if (next === '\r' || next === '\n') {
        insertAtCursor('\n');
        resetTabCompletion();
        needsPaint = true;
        idx += 2;
        continue;
      }

      // Alt+B / Alt+F / Alt+D (readline word movement & forward word delete)
      if (next === 'b' || next === 'B') {
        ed.cursorIndex = moveWordBackward(ed.inputBuffer, ed.cursorIndex);
        needsPaint = true;
        idx += 2;
        continue;
      }
      if (next === 'f' || next === 'F') {
        ed.cursorIndex = moveWordForward(ed.inputBuffer, ed.cursorIndex);
        needsPaint = true;
        idx += 2;
        continue;
      }
      if (next === 'd' || next === 'D') {
        const res = deleteWordForward(ed.inputBuffer, ed.cursorIndex);
        ed.inputBuffer = res.buffer;
        ed.cursorIndex = res.cursorIndex;
        resetTabCompletion();
        needsPaint = true;
        idx += 2;
        continue;
      }

      // SS3 sequences (\x1bOd / \x1bOc for Ctrl+Left / Ctrl+Right in rxvt/tmux)
      if (next === 'O') {
        const ss3 = data.slice(idx, idx + 3);
        if (ss3 === '\x1bOd') {
          ed.cursorIndex = moveWordBackward(ed.inputBuffer, ed.cursorIndex);
          needsPaint = true;
        } else if (ss3 === '\x1bOc') {
          ed.cursorIndex = moveWordForward(ed.inputBuffer, ed.cursorIndex);
          needsPaint = true;
        }
        idx += 3;
        continue;
      }

      if (next === '[') {
        let seqEnd = idx + 2;
        while (
          seqEnd < data.length &&
          data.charCodeAt(seqEnd) >= 0x20 &&
          data.charCodeAt(seqEnd) <= 0x3f
        ) {
          seqEnd++;
        }
        const seq =
          seqEnd < data.length ? data.slice(idx, seqEnd + 1) : data.slice(idx);
        idx = seqEnd < data.length ? seqEnd + 1 : data.length;

        const chars = cpArray(ed.inputBuffer);
        if (NEWLINE_CSI.has(seq)) {
          insertAtCursor('\n');
          resetTabCompletion();
          needsPaint = true;
        } else if (BACKWARD_WORD_CSI.has(seq)) {
          const res = deleteWordBackward(ed.inputBuffer, ed.cursorIndex);
          ed.inputBuffer = res.buffer;
          ed.cursorIndex = res.cursorIndex;
          resetTabCompletion();
          needsPaint = true;
        } else if (SINGLE_BACKSPACE_CSI.has(seq)) {
          if (ed.cursorIndex > 0) {
            chars.splice(ed.cursorIndex - 1, 1);
            ed.inputBuffer = chars.join('');
            ed.cursorIndex--;
            resetTabCompletion();
            needsPaint = true;
          }
        } else if (FORWARD_WORD_CSI.has(seq)) {
          const res = deleteWordForward(ed.inputBuffer, ed.cursorIndex);
          ed.inputBuffer = res.buffer;
          ed.cursorIndex = res.cursorIndex;
          resetTabCompletion();
          needsPaint = true;
        } else if (WORD_LEFT_CSI.has(seq)) {
          ed.cursorIndex = moveWordBackward(ed.inputBuffer, ed.cursorIndex);
          needsPaint = true;
        } else if (WORD_RIGHT_CSI.has(seq)) {
          ed.cursorIndex = moveWordForward(ed.inputBuffer, ed.cursorIndex);
          needsPaint = true;
        } else if (seq === '\x1b[D') {
          ed.cursorIndex = Math.max(0, ed.cursorIndex - 1);
          needsPaint = true;
        } else if (seq === '\x1b[C') {
          ed.cursorIndex = Math.min(chars.length, ed.cursorIndex + 1);
          needsPaint = true;
        } else if (seq === '\x1b[H' || seq === '\x1b[1~') {
          ed.cursorIndex = lineBounds(chars, ed.cursorIndex).start;
          needsPaint = true;
        } else if (seq === '\x1b[F' || seq === '\x1b[4~') {
          ed.cursorIndex = lineBounds(chars, ed.cursorIndex).end;
          needsPaint = true;
        } else if (seq === '\x1b[3~') {
          if (ed.cursorIndex < chars.length) {
            chars.splice(ed.cursorIndex, 1);
            ed.inputBuffer = chars.join('');
            resetTabCompletion();
            needsPaint = true;
          }
        } else if (seq === '\x1b[A') {
          const above = moveCursorLine(ed.inputBuffer, ed.cursorIndex, -1);
          if (above !== null) {
            ed.cursorIndex = above;
            needsPaint = true;
          } else if (ed.history.length > 0) {
            ed.historyCursor = Math.max(0, ed.historyCursor - 1);
            ed.inputBuffer = ed.history[ed.historyCursor] ?? '';
            ed.cursorIndex = cpArray(ed.inputBuffer).length;
            resetTabCompletion();
            needsPaint = true;
          }
        } else if (seq === '\x1b[B') {
          const below = moveCursorLine(ed.inputBuffer, ed.cursorIndex, 1);
          if (below !== null) {
            ed.cursorIndex = below;
            needsPaint = true;
          } else if (ed.history.length > 0) {
            ed.historyCursor = Math.min(ed.history.length, ed.historyCursor + 1);
            ed.inputBuffer = ed.history[ed.historyCursor] ?? '';
            ed.cursorIndex = cpArray(ed.inputBuffer).length;
            resetTabCompletion();
            needsPaint = true;
          }
        } else if (seq === '\x1b[5~' || seq.startsWith('\x1b[<64;')) {
          ed.scrollOffset += 4;
          needsPaint = true;
        } else if (seq === '\x1b[6~' || seq.startsWith('\x1b[<65;')) {
          ed.scrollOffset = Math.max(0, ed.scrollOffset - 4);
          needsPaint = true;
        }
        continue;
      }

      // Standalone Esc clears any transient completion state without losing typed text
      idx += next !== undefined ? 2 : 1;
      continue;
    }

    const ch = data[idx]!;

    // Tab: completes /command prefix when typing a leading slash command, else cycles @target
    if (ch === '\t') {
      const trimmed = ed.inputBuffer.trimStart();
      if (trimmed.startsWith('/') && !/\s/.test(trimmed)) {
        const prefix = ed.tabPrefix || trimmed.slice(1);
        const matches = completeCommand(prefix, 'cockpit');
        if (matches.length > 0) {
          ed.tabPrefix = prefix;
          const chosen = matches[ed.tabCycleIndex % matches.length]!;
          ed.tabCycleIndex++;
          ed.inputBuffer =
            matches.length === 1 ? `/${chosen.name} ` : `/${chosen.name}`;
          ed.cursorIndex = cpArray(ed.inputBuffer).length;
          if (matches.length === 1) {
            resetTabCompletion();
          }
          ed.statusFlash = `/${chosen.name}${chosen.args ? ` ${chosen.args}` : ''} — ${chosen.description}`;
          needsPaint = true;
          idx++;
          continue;
        }
      }

      const curIdx = TARGET_CYCLE.indexOf(ed.target);
      ed.target = TARGET_CYCLE[(curIdx + 1) % TARGET_CYCLE.length]!;
      ed.statusFlash = `Target → @${ed.target}`;
      needsPaint = true;
      idx++;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\n' && sawCr) {
        sawCr = false;
        idx++;
        continue;
      }
      // Enter sends \r in raw mode, so a bare \n is Ctrl+J: a line break in every terminal.
      if (ch === '\n') {
        insertAtCursor('\n');
        resetTabCompletion();
        needsPaint = true;
        idx++;
        continue;
      }
      sawCr = true;
      const toSend = ed.inputBuffer;
      ed.inputBuffer = '';
      ed.cursorIndex = 0;
      resetTabCompletion();
      needsPaint = true;
      callbacks.onSubmit(toSend);
      idx++;
      continue;
    }
    sawCr = false;

    if (ch === '\x03') {
      if (ed.inputBuffer.length > 0) {
        ed.inputBuffer = '';
        ed.cursorIndex = 0;
        resetTabCompletion();
        ed.statusFlash = 'Cleared input · /exit ends the session';
        needsPaint = true;
      } else if (confirmQuit('Ctrl+C')) {
        callbacks.onQuit();
        return { needsPaint: false, quitting: true };
      }
      idx++;
      continue;
    }

    if (ch === '\x04') {
      if (ed.inputBuffer.length === 0 && confirmQuit('Ctrl+D')) {
        callbacks.onQuit();
        return { needsPaint: false, quitting: true };
      }
      idx++;
      continue;
    }

    // Plain Backspace (\x7f = DEL) -> delete single character backward
    if (ch === '\x7f') {
      if (ed.cursorIndex > 0) {
        const chars = cpArray(ed.inputBuffer);
        chars.splice(ed.cursorIndex - 1, 1);
        ed.inputBuffer = chars.join('');
        ed.cursorIndex--;
        resetTabCompletion();
        needsPaint = true;
      }
      idx++;
      continue;
    }

    // Ctrl+Backspace (\x08 = ^H / BS) and Ctrl+W (\x17) -> delete previous word!
    if (ch === '\x08' || ch === '\x17') {
      const res = deleteWordBackward(ed.inputBuffer, ed.cursorIndex);
      ed.inputBuffer = res.buffer;
      ed.cursorIndex = res.cursorIndex;
      resetTabCompletion();
      needsPaint = true;
      idx++;
      continue;
    }

    // Ctrl+U clears entire line
    if (ch === '\x15') {
      ed.inputBuffer = '';
      ed.cursorIndex = 0;
      resetTabCompletion();
      needsPaint = true;
      idx++;
      continue;
    }

    // Ctrl+K deletes from cursor to end of line
    if (ch === '\x0b') {
      const chars = cpArray(ed.inputBuffer);
      if (ed.cursorIndex < chars.length) {
        ed.inputBuffer = chars.slice(0, ed.cursorIndex).join('');
        resetTabCompletion();
        needsPaint = true;
      }
      idx++;
      continue;
    }

    if (ch === '\x01') {
      ed.cursorIndex = 0;
      needsPaint = true;
      idx++;
      continue;
    }

    if (ch === '\x05') {
      ed.cursorIndex = cpArray(ed.inputBuffer).length;
      needsPaint = true;
      idx++;
      continue;
    }

    const cp = data.codePointAt(idx)!;
    const step = cp > 0xffff ? 2 : 1;
    if (cp >= 0x20 && cp !== 0x7f && !(cp >= 0x80 && cp <= 0x9f)) {
      insertAtCursor(data.slice(idx, idx + step));
      needsPaint = true;
    }
    idx += step;
  }

  return { needsPaint, quitting: false };
}

export async function runCockpitApp(options: CockpitAppOptions): Promise<void> {
  let snapshot = await brokerRequest<SessionSnapshot>(
    options.socketPath,
    'GET',
    '/snapshot?radar=1',
  );
  const ed = createInitialEditorState(Boolean(snapshot.webUrl));
  let closed = false;

  const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);

  const paint = (): void => {
    if (!isTty || closed) return;
    const frame = renderCockpitFrame({
      snapshot,
      target: ed.target,
      inputBuffer: ed.inputBuffer,
      cursorIndex: ed.cursorIndex,
      scrollOffset: ed.scrollOffset,
      statusFlash: ed.statusFlash,
      reader: ed.reader,
      cols: process.stdout.columns || 120,
      rows: process.stdout.rows || 14,
    });
    if (frame.clampedScrollOffset !== undefined) {
      ed.scrollOffset = frame.clampedScrollOffset;
    }
    if (ed.reader && frame.clampedReaderScrollTop !== undefined) {
      ed.reader.scrollTop = frame.clampedReaderScrollTop;
    }
    process.stdout.write(frame.ansi);
  };

  // Live SSE subscription over Unix socket
  let sseReq: http.ClientRequest | undefined;
  const connectSse = (): void => {
    if (closed) return;
    sseReq = http.request(
      {
        socketPath: options.socketPath,
        path: '/events',
        method: 'GET',
      },
      (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buf += chunk;
          let boundary = buf.indexOf('\n\n');
          while (boundary !== -1) {
            const rawEvent = buf.slice(0, boundary);
            buf = buf.slice(boundary + 2);
            boundary = buf.indexOf('\n\n');

            if (!rawEvent.startsWith('event: snapshot\n')) continue;
            const lines = rawEvent.split('\n');
            for (const line of lines) {
              if (line.startsWith('data: ')) {
                try {
                  snapshot = JSON.parse(line.slice(6)) as SessionSnapshot;
                  paint();
                } catch {
                  // ignore malformed frame
                }
              }
            }
          }
        });
        res.on('end', () => {
          if (!closed) {
            setTimeout(connectSse, 500).unref();
          }
        });
      },
    );
    sseReq.on('error', () => {
      if (!closed) {
        setTimeout(connectSse, 750).unref();
      }
    });
    sseReq.end();
  };
  connectSse();

  // Periodic background git radar refresh every 4s
  const radarTimer = setInterval(() => {
    if (closed) return;
    void brokerRequest<SessionSnapshot>(
      options.socketPath,
      'GET',
      '/snapshot?radar=1',
      undefined,
      1500,
    )
      .then((fresh) => {
        snapshot = fresh;
        paint();
      })
      .catch(() => {});
  }, 4000);
  radarTimer.unref();

  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  const shutdown = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearInterval(radarTimer);
    sseReq?.destroy();
    if (isTty) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
      process.stdout.write('\x1b[>4;0m\x1b[?2004l\x1b[?1049l');
    }
    await options.onQuit();
    resolveExit();
  };

  const submitLine = async (line: string): Promise<void> => {
    const clean = line.trim();
    if (!clean) return;
    ed.history.push(clean);
    ed.historyCursor = ed.history.length;
    ed.scrollOffset = 0;

    try {
      const outcome = await handleCockpitInput(clean, {
        socketPath: options.socketPath,
        currentTarget: ed.target,
        setTarget: (next) => {
          ed.target = next;
        },
        dispatchPrompt: options.dispatchPrompt,
        focusPane: options.focusPane,
        requestQuit: shutdown,
        detach: options.detach,
      });
      if (outcome.flash) {
        ed.statusFlash = outcome.flash;
      }
      if (outcome.openReader) {
        ed.reader = {
          ...outcome.openReader,
          scrollTop: 0,
        };
      }
      if (!outcome.quitting) {
        paint();
      }
    } catch (err) {
      ed.statusFlash = `Error: ${err instanceof Error ? err.message : String(err)}`;
      paint();
    }
  };

  // Non-TTY line mode (great for automated E2E / headless tests!)
  if (!isTty) {
    const rl = readline.createInterface({
      input: process.stdin,
      crlfDelay: Infinity,
    });
    rl.on('line', (line) => {
      void submitLine(line);
    });
    rl.on('close', () => {
      void shutdown();
    });
    return exitPromise;
  }

  // Interactive Raw-Mode ANSI TUI (+ modifyOtherKeys level 1 for unambiguous Ctrl+Backspace / Ctrl+Arrow)
  process.stdout.write('\x1b[?1049h\x1b[?2004h\x1b[>4;1m');
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');

  process.stdout.on('resize', () => {
    paint();
  });

  process.stdin.on('data', (data: string) => {
    if (closed) return;
    const res = applyRawKeystrokeChunk(ed, data, {
      onSubmit: (toSend) => {
        paint();
        void submitLine(toSend);
      },
      onQuit: () => {
        // Same unfinished-work check as typing the command.
        void submitLine('/exit');
      },
      pageRows: process.stdout.rows || 14,
    });
    if (res.needsPaint && !res.quitting && !closed) {
      paint();
    }
  });

  paint();
  return exitPromise;
}
