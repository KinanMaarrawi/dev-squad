import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import type { WakeResult } from '../shared/protocol.js';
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

export async function injectPromptIntoPane(
  options: TmuxInjectOptions,
): Promise<WakeResult> {
  const cleanText = options.text.trim();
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
    [...sock, 'send-keys', '-t', options.paneId, 'Enter'],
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
