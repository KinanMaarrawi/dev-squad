import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import type { PaneProbe, WakeResult } from '../shared/protocol.js';
import { buildTmuxEnv } from './controller.js';

export interface TmuxInjectOptions {
  paneId: string;
  text: string;
  tmuxSocketName?: string;
  bracketed?: boolean;
  submitDelayMs?: number;
}

function runTmuxCommand(
  args: string[],
  stdinText?: string,
  tmuxSocketName?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('tmux', args, {
      stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env: buildTmuxEnv(tmuxSocketName),
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    child.stdout?.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => errChunks.push(chunk));

    child.on('error', (err) => {
      resolve({ code: 1, stdout: '', stderr: err.message });
    });

    child.on('close', (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });

    if (stdinText !== undefined && child.stdin) {
      child.stdin.write(stdinText, 'utf8');
      child.stdin.end();
    }
  });
}

function prefixSocketArgs(tmuxSocketName?: string): string[] {
  return tmuxSocketName ? ['-L', tmuxSocketName] : [];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const paneQueues = new Map<string, Promise<unknown>>();

/** Paste + Enter must be atomic per pane, or two prompts merge into one submission. */
export function injectPromptIntoPane(
  options: TmuxInjectOptions,
): Promise<WakeResult> {
  const key = `${options.tmuxSocketName ?? ''}:${options.paneId}`;
  const previous = paneQueues.get(key) ?? Promise.resolve();
  const current = previous.then(() => injectNow(options));
  const settled = current.catch(() => {});
  paneQueues.set(key, settled);
  void settled.then(() => {
    if (paneQueues.get(key) === settled) paneQueues.delete(key);
  });
  return current;
}

async function injectNow(
  options: TmuxInjectOptions,
): Promise<WakeResult> {
  // Control characters could end the bracketed paste early and be read as keystrokes.
  const cleanText = options.text
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .trim();
  if (!cleanText) {
    return { delivered: false, reason: 'Empty prompt text' };
  }

  const sock = prefixSocketArgs(options.tmuxSocketName);

  // Verify target pane still exists
  const check = await runTmuxCommand(
    [...sock, 'display-message', '-p', '-t', options.paneId, '#{pane_id}'],
    undefined,
    options.tmuxSocketName,
  );
  if (check.code !== 0 || !check.stdout.trim()) {
    return {
      delivered: false,
      reason: `Target tmux pane ${options.paneId} is not available`,
    };
  }

  // In a scrolled-back pane, Enter goes to tmux's copy mode and never reaches the agent.
  const leaveScrollback = [
    'if-shell',
    '-F',
    '-t',
    options.paneId,
    '#{pane_in_mode}',
    `send-keys -t ${options.paneId} -X cancel`,
  ];

  const bufferName = `devsquad-${crypto.randomUUID().slice(0, 8)}`;
  const load = await runTmuxCommand(
    [...sock, 'load-buffer', '-b', bufferName, '-'],
    cleanText,
    options.tmuxSocketName,
  );
  if (load.code !== 0) {
    return {
      delivered: false,
      reason: `tmux load-buffer failed: ${load.stderr.trim()}`,
    };
  }

  const pasteArgs = [
    ...sock,
    'paste-buffer',
    '-d',
    ...(options.bracketed !== false ? ['-p'] : []),
    '-b',
    bufferName,
    '-t',
    options.paneId,
  ];
  const paste = await runTmuxCommand(
    pasteArgs,
    undefined,
    options.tmuxSocketName,
  );
  if (paste.code !== 0) {
    return {
      delivered: false,
      reason: `tmux paste-buffer failed: ${paste.stderr.trim()}`,
    };
  }

  await sleep(options.submitDelayMs ?? 70);

  const enter = await runTmuxCommand(
    [...sock, ...leaveScrollback, ';', 'send-keys', '-t', options.paneId, 'Enter'],
    undefined,
    options.tmuxSocketName,
  );
  if (enter.code !== 0) {
    return {
      delivered: false,
      reason: `tmux send-keys Enter failed: ${enter.stderr.trim()}`,
    };
  }

  return { delivered: true };
}

const DIALOG_FOOTER =
  /\u2191\s*\/?\s*\u2193.*navigate|\benter (?:to )?(?:select|confirm|continue|submit)\b|\btab to amend\b/i;
const DIALOG_CHOICE = /^[\s\u2502|]*[\u276f\u203a>]\s*\d+[.)]\s/;
const OTHER_CHOICE = /^[\s\u2502|]*\d+[.)]\s/;
const BUSY_FOOTER = /\besc to (?:interrupt|cancel)\b/i;
const BUSY_SPINNER = /\u2026\s*\((?:\d+[hms]\s*)+/;
const INPUT_BOX = /^[\s\u2502|]*[\u276f\u203a>](?:\s|$)/;

/** Works out what an agent's terminal UI is doing from its visible text. */
export function classifyPaneScreen(screen: string): PaneProbe {
  const lines = screen.split('\n').filter((line) => line.trim());
  const footer = lines.slice(-4);
  const tail = lines.slice(-14);
  const choice = tail.findLastIndex((line) => DIALOG_CHOICE.test(line));
  // A dialog replaces the input box; numbered text above one is just an earlier prompt.
  const openChoice =
    choice !== -1 &&
    !tail.slice(choice + 1).some((line) => INPUT_BOX.test(line)) &&
    tail.some((line, i) => i !== choice && OTHER_CHOICE.test(line));
  // Checked before "busy": dialogs also offer "esc to cancel".
  if (openChoice || footer.some((line) => DIALOG_FOOTER.test(line))) {
    const question = lines
      .slice(-24)
      .map((line) => line.replace(/^[\s\u2502|]+|[\s\u2502|]+$/g, ''))
      .filter((line) => line.endsWith('?'))
      .pop();
    return { state: 'dialog', screen, ...(question ? { detail: question.slice(0, 160) } : {}) };
  }
  if (
    footer.some((line) => BUSY_FOOTER.test(line)) ||
    tail.some((line) => BUSY_SPINNER.test(line))
  ) {
    return { state: 'busy', screen };
  }
  if (lines.slice(-8).some((line) => INPUT_BOX.test(line))) {
    // Leave out the footer: a clock in a custom status line would look like activity.
    return { state: 'ready', screen: lines.slice(0, -3).join('\n') };
  }
  return { state: 'unknown', screen };
}

export async function probePane(paneId: string, tmuxSocketName?: string): Promise<PaneProbe> {
  const sock = prefixSocketArgs(tmuxSocketName);
  const info = await runTmuxCommand(
    [...sock, 'display-message', '-p', '-t', paneId, '#{pane_id} #{pane_dead}'],
    undefined,
    tmuxSocketName,
  );
  if (info.code !== 0 || info.stdout.trim() !== `${paneId} 0`) return { state: 'gone' };
  const capture = await runTmuxCommand(
    [...sock, 'capture-pane', '-p', '-t', paneId],
    undefined,
    tmuxSocketName,
  );
  return capture.code === 0 ? classifyPaneScreen(capture.stdout) : { state: 'unknown' };
}
