import http from 'node:http';
import readline from 'node:readline';
import { brokerRequest } from '../broker/server.js';
import type {
  AgentId,
  DispatchTarget,
  SessionSnapshot,
} from '../shared/protocol.js';
import { handleCockpitInput } from './commands.js';
import { renderCockpitFrame } from './render.js';

export interface CockpitAppOptions {
  socketPath: string;
  dispatchPrompt: (target: DispatchTarget, text: string) => Promise<void>;
  focusPane?: (target: AgentId | 'cockpit') => boolean;
  onQuit: () => Promise<void> | void;
}

const TARGET_CYCLE: DispatchTarget[] = ['both', 'claude', 'gemini'];

export async function runCockpitApp(options: CockpitAppOptions): Promise<void> {
  let snapshot = await brokerRequest<SessionSnapshot>(
    options.socketPath,
    'GET',
    '/snapshot?radar=1',
  );
  let target: DispatchTarget = 'both';
  let inputBuffer = '';
  let cursorIndex = 0;
  let scrollOffset = 0;
  let statusFlash = snapshot.webUrl
    ? `Flight Deck Web UI ready at ${snapshot.webUrl} · Type /help for playbooks`
    : 'Squad ready · Tab cycles target · /split /duel /review /baton /conserve';
  let closed = false;

  const history: string[] = [];
  let historyCursor = -1;

  const isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);

  const paint = (): void => {
    if (!isTty || closed) return;
    const frame = renderCockpitFrame({
      snapshot,
      target,
      inputBuffer,
      cursorIndex,
      scrollOffset,
      statusFlash,
      cols: process.stdout.columns || 120,
      rows: process.stdout.rows || 14,
    });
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
      process.stdout.write('\x1b[?2004l\x1b[?1049l');
    }
    await options.onQuit();
    resolveExit();
  };

  const submitLine = async (line: string): Promise<void> => {
    const clean = line.trim();
    if (!clean) return;
    history.push(clean);
    historyCursor = history.length;
    scrollOffset = 0;

    try {
      const outcome = await handleCockpitInput(clean, {
        socketPath: options.socketPath,
        currentTarget: target,
        setTarget: (next) => {
          target = next;
        },
        dispatchPrompt: options.dispatchPrompt,
        focusPane: options.focusPane,
        requestQuit: shutdown,
      });
      if (outcome.flash) {
        statusFlash = outcome.flash;
      }
      if (!outcome.quitting) {
        paint();
      }
    } catch (err) {
      statusFlash = `Error: ${err instanceof Error ? err.message : String(err)}`;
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

  // Interactive Raw-Mode ANSI TUI
  process.stdout.write('\x1b[?1049h\x1b[?2004h');
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');

  process.stdout.on('resize', () => {
    paint();
  });

  let inBracketedPaste = false;
  let pasteAccumulator = '';

  process.stdin.on('data', (data: string) => {
    if (closed) return;

    // Handle bracketed paste sequences cleanly
    if (data.includes('\x1b[200~') || inBracketedPaste) {
      pasteAccumulator += data;
      inBracketedPaste = true;
      if (pasteAccumulator.includes('\x1b[201~')) {
        const cleaned = pasteAccumulator
          .replace(/\x1b\[200~/g, '')
          .replace(/\x1b\[201~/g, '')
          .replace(/[\r\n]+/g, ' ');
        inputBuffer =
          inputBuffer.slice(0, cursorIndex) +
          cleaned +
          inputBuffer.slice(cursorIndex);
        cursorIndex += cleaned.length;
        pasteAccumulator = '';
        inBracketedPaste = false;
        paint();
      }
      return;
    }

    // Tab cycles @both -> @claude -> @gemini
    if (data === '\t') {
      const idx = TARGET_CYCLE.indexOf(target);
      target = TARGET_CYCLE[(idx + 1) % TARGET_CYCLE.length]!;
      statusFlash = `Target → @${target}`;
      paint();
      return;
    }

    // Enter submits
    if (data === '\r' || data === '\n') {
      const toSend = inputBuffer;
      inputBuffer = '';
      cursorIndex = 0;
      paint();
      void submitLine(toSend);
      return;
    }

    // Ctrl+C clears buffer if typing, otherwise quits cleanly
    if (data === '\x03') {
      if (inputBuffer.length > 0) {
        inputBuffer = '';
        cursorIndex = 0;
        statusFlash = 'Cleared input (press Ctrl+C again or /quit to exit)';
        paint();
      } else {
        void shutdown();
      }
      return;
    }

    // Ctrl+D exits when empty
    if (data === '\x04') {
      if (inputBuffer.length === 0) {
        void shutdown();
      }
      return;
    }

    // Backspace
    if (data === '\x7f' || data === '\b') {
      if (cursorIndex > 0) {
        inputBuffer =
          inputBuffer.slice(0, cursorIndex - 1) +
          inputBuffer.slice(cursorIndex);
        cursorIndex--;
        paint();
      }
      return;
    }

    // Ctrl+U clears line
    if (data === '\x15') {
      inputBuffer = '';
      cursorIndex = 0;
      paint();
      return;
    }

    // Ctrl+A / Home
    if (data === '\x01' || data === '\x1b[H' || data === '\x1b[1~') {
      cursorIndex = 0;
      paint();
      return;
    }

    // Ctrl+E / End
    if (data === '\x05' || data === '\x1b[F' || data === '\x1b[4~') {
      cursorIndex = inputBuffer.length;
      paint();
      return;
    }

    //Ctrl+W deletes previous word
    if (data === '\x17') {
      if (cursorIndex > 0) {
        const before = inputBuffer.slice(0, cursorIndex);
        const trimmedBefore = before.replace(/\S+\s*$/, '');
        inputBuffer = trimmedBefore + inputBuffer.slice(cursorIndex);
        cursorIndex = trimmedBefore.length;
        paint();
      }
      return;
    }

    // Arrow keys & PageUp/PageDown
    if (data === '\x1b[D') {
      cursorIndex = Math.max(0, cursorIndex - 1);
      paint();
      return;
    }
    if (data === '\x1b[C') {
      cursorIndex = Math.min(inputBuffer.length, cursorIndex + 1);
      paint();
      return;
    }
    if (data === '\x1b[3~') {
      if (cursorIndex < inputBuffer.length) {
        inputBuffer =
          inputBuffer.slice(0, cursorIndex) +
          inputBuffer.slice(cursorIndex + 1);
        paint();
      }
      return;
    }
    if (data === '\x1b[A') {
      if (history.length > 0) {
        historyCursor = Math.max(0, historyCursor - 1);
        inputBuffer = history[historyCursor] ?? '';
        cursorIndex = inputBuffer.length;
        paint();
      }
      return;
    }
    if (data === '\x1b[B') {
      if (history.length > 0) {
        historyCursor = Math.min(history.length, historyCursor + 1);
        inputBuffer = history[historyCursor] ?? '';
        cursorIndex = inputBuffer.length;
        paint();
      }
      return;
    }
    if (data === '\x1b[5~') {
      scrollOffset += 4;
      paint();
      return;
    }
    if (data === '\x1b[6~') {
      scrollOffset = Math.max(0, scrollOffset - 4);
      paint();
      return;
    }

    // Ignore unknown escape sequences
    if (data.startsWith('\x1b')) {
      return;
    }

    // Printable characters
    const printable = data.replace(/[\r\n\x00-\x1f]/g, '');
    if (printable.length > 0) {
      inputBuffer =
        inputBuffer.slice(0, cursorIndex) +
        printable +
        inputBuffer.slice(cursorIndex);
      cursorIndex += printable.length;
      paint();
    }
  });

  paint();
  return exitPromise;
}
