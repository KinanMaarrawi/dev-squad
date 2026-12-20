import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brokerRequest } from '../broker/server.js';
import type { PollStopResult } from '../broker/relay.js';
import { resolveActiveSession } from '../shared/paths.js';
import {
  type AgentId,
  type SquadLineup,
  buildDualAgentPrompt,
} from '../shared/protocol.js';

export interface HookIoOverride {
  stdinText?: string;
  writeStdout?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
}

async function readStdinWithTimeout(timeoutMs = 600): Promise<string> {
  if (process.stdin.isTTY) {
    return '{}';
  }
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;

    const finish = (result: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish(Buffer.concat(chunks).toString('utf8') || '{}');
    }, timeoutMs);
    timer.unref();

    process.stdin.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
    });
    process.stdin.on('end', () => {
      finish(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', () => {
      finish('{}');
    });
  });
}

function parseFlag(argv: string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag && typeof argv[i + 1] === 'string') {
      return argv[i + 1];
    }
  }
  return undefined;
}

export async function runHookCli(
  argv: string[] = process.argv.slice(2),
  io?: HookIoOverride,
): Promise<number> {
  const emit = (obj: Record<string, unknown>): number => {
    const out = `${JSON.stringify(obj)}\n`;
    if (io?.writeStdout) {
      io.writeStdout(out);
    } else {
      process.stdout.write(out);
    }
    return 0;
  };

  try {
    const env = io?.env ?? process.env;
    const platform = parseFlag(argv, '--platform');
    const event = parseFlag(argv, '--event');

    // Hard fail-open when not launched inside an active dev-squad session
    const envSessionId = env.DEV_SQUAD_SESSION_ID;
    const envSocketPath = env.DEV_SQUAD_SOCKET;
    if (!envSessionId && !envSocketPath) {
      return emit({});
    }

    const active = resolveActiveSession({
      sessionId: envSessionId,
      socketPath: envSocketPath,
    });
    if (!active) {
      return emit({});
    }

    const rawStdin =
      io?.stdinText !== undefined
        ? io.stdinText
        : await readStdinWithTimeout(600);
    let payload: Record<string, unknown> = {};
    try {
      const parsed = rawStdin.trim() ? (JSON.parse(rawStdin) as unknown) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }

    const socketPath = active.socketPath;
    const lineup: SquadLineup =
      env.DEV_SQUAD_LINEUP === 'twin-agy' || env.DEV_SQUAD_LINEUP === 'demo'
        ? env.DEV_SQUAD_LINEUP
        : 'claude+agy';

    // ---------------- Antigravity (agy) ----------------
    if (platform === 'agy') {
      const agyAgent: AgentId =
        env.DEV_SQUAD_AGENT === 'claude' ? 'claude' : 'gemini';

      if (event === 'SessionStart') {
        await brokerRequest(
          socketPath,
          'POST',
          '/agents/status',
          { agent: agyAgent, status: 'idle' },
          1500,
        );
        const workspacePaths = Array.isArray(payload.workspacePaths)
          ? payload.workspacePaths.filter(
              (x): x is string => typeof x === 'string',
            )
          : [];
        const workspaceRoot =
          workspacePaths[0] ||
          (typeof payload.cwd === 'string' ? payload.cwd : process.cwd());

        const promptText = buildDualAgentPrompt(agyAgent, workspaceRoot, lineup);
        return emit({
          injectSteps: [
            {
              systemMessage: {
                systemMessage: promptText,
              },
            },
          ],
        });
      }

      if (event === 'PreInvocation') {
        if (payload.invocationNum === 0) {
          await brokerRequest(
            socketPath,
            'POST',
            '/agents/status',
            { agent: agyAgent, status: 'busy' },
            1500,
          );
        }
        return emit({});
      }

      if (event === 'Stop') {
        const continuationActive = payload.continuationActive === true;
        const terminationReason =
          typeof payload.terminationReason === 'string'
            ? payload.terminationReason
            : undefined;

        if (
          continuationActive ||
          (terminationReason !== undefined &&
            terminationReason.length > 0 &&
            terminationReason !== 'NO_TOOL_CALL')
        ) {
          await brokerRequest(
            socketPath,
            'POST',
            '/agents/status',
            { agent: agyAgent, status: 'idle' },
            1500,
          );
          return emit({});
        }

        const stopRes = await brokerRequest<PollStopResult>(
          socketPath,
          'POST',
          '/relay/poll-stop',
          { agent: agyAgent },
          1500,
        );

        if (stopRes.shouldContinue && stopRes.prompt) {
          return emit({
            decision: 'continue',
            reason: stopRes.prompt,
          });
        }
        return emit({});
      }

      return emit({});
    }

    // ---------------- Claude Code (claude) ----------------
    if (platform === 'claude') {
      const claudeAgent: AgentId =
        env.DEV_SQUAD_AGENT === 'gemini' ? 'gemini' : 'claude';

      if (event === 'SessionStart') {
        await brokerRequest(
          socketPath,
          'POST',
          '/agents/status',
          { agent: claudeAgent, status: 'idle' },
          1500,
        );
        return emit({});
      }

      if (event === 'UserPromptSubmit') {
        await brokerRequest(
          socketPath,
          'POST',
          '/agents/status',
          { agent: claudeAgent, status: 'busy' },
          1500,
        );
        return emit({});
      }

      if (event === 'Stop') {
        if (payload.stop_hook_active === true) {
          await brokerRequest(
            socketPath,
            'POST',
            '/agents/status',
            { agent: claudeAgent, status: 'idle' },
            1500,
          );
          return emit({});
        }

        const stopRes = await brokerRequest<PollStopResult>(
          socketPath,
          'POST',
          '/relay/poll-stop',
          { agent: claudeAgent },
          1500,
        );

        if (stopRes.shouldContinue && stopRes.prompt) {
          return emit({
            decision: 'block',
            reason: stopRes.prompt,
          });
        }
        return emit({});
      }

      return emit({});
    }

    return emit({});
  } catch {
    // Hard fail-open guarantee: never block or crash an agent turn
    return emit({});
  }
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const argPath = fs.realpathSync(process.argv[1]);
    return selfPath === argPath;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void runHookCli().then((code) => {
    process.exitCode = code;
  });
}
