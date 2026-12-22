import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brokerRequest } from '../broker/server.js';
import type { PollStopResult } from '../broker/relay.js';
import { resolveActiveSession } from '../shared/paths.js';
import {
  DEFAULT_LINEUP,
  type AgentId,
  type AgentRunStatus,
  type SquadLineup,
  buildDualAgentPrompt,
  parseLineup,
} from '../shared/protocol.js';

const LIMIT_REASONS: Record<string, string> = {
  rate_limit: 'Usage limit reached',
  billing_error: 'Billing problem',
  authentication_failed: 'Signed out: run /login in its pane',
  oauth_org_not_allowed: 'Account not allowed by the organisation',
  account_on_hold: 'Account on hold',
  cloud_credential_error: 'Cloud credentials need attention',
  model_not_found: 'Model not available',
  server_error: 'Claude servers returned an error',
  max_output_tokens: 'Reply hit the output limit',
  invalid_request: 'Request was rejected',
};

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

interface HookCall {
  event: string | undefined;
  payload: Record<string, unknown>;
  socketPath: string;
  lineup: SquadLineup;
  env: NodeJS.ProcessEnv;
  /** Writes the reply the CLI expects; `{}` means "carry on". */
  emit: (reply: Record<string, unknown>) => number;
}

type PlatformHandler = (call: HookCall) => Promise<number>;

const handleAgy: PlatformHandler = async ({ event, payload, socketPath, lineup, env, emit }) => {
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
    const terminationReason =
      typeof payload.terminationReason === 'string'
        ? payload.terminationReason
        : undefined;

    if (
      terminationReason !== undefined &&
      terminationReason.length > 0 &&
      terminationReason !== 'NO_TOOL_CALL'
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

    // Continued turns poll too: the hop cap, not this hook, prevents endless relays.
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
};

const handleClaude: PlatformHandler = async ({ event, payload, socketPath, env, emit }) => {
  const claudeAgent: AgentId =
    env.DEV_SQUAD_AGENT === 'gemini' ? 'gemini' : 'claude';

  const report = async (
    status: AgentRunStatus,
    extra: { reason?: string; onlyIf?: AgentRunStatus[]; interrupted?: boolean } = {},
  ): Promise<number> => {
    await brokerRequest(
      socketPath,
      'POST',
      '/agents/status',
      { agent: claudeAgent, status, ...extra },
      1500,
    );
    return emit({});
  };

  if (event === 'SessionStart') {
    // Compaction re-fires SessionStart, possibly mid-turn: keep the current status.
    return payload.source === 'compact' ? emit({}) : report('idle');
  }

  if (event === 'UserPromptSubmit') return report('busy');

  if (event === 'PermissionRequest') {
    const tool = typeof payload.tool_name === 'string' ? payload.tool_name : 'a tool';
    return report('waiting', { reason: `Asking permission to use ${tool}` });
  }

  if (event === 'Notification') {
    // Sent about a minute after a turn ended, so never let it hide a usage limit.
    if (payload.notification_type === 'idle_prompt') {
      return report('idle', { onlyIf: ['busy', 'waiting'] });
    }
    return report('waiting', {
      reason: typeof payload.message === 'string' ? payload.message : 'Needs your answer',
      onlyIf: ['starting', 'idle', 'busy'],
    });
  }

  // The dialog was answered. Runs in the background, so it may arrive after Stop.
  if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
    return report('busy', { onlyIf: ['waiting'] });
  }

  if (event === 'Interrupt') {
    return report('idle', { reason: 'Interrupted', interrupted: true });
  }

  if (event === 'StopFailure') {
    const error = typeof payload.error === 'string' ? payload.error : 'unknown';
    if (error === 'max_output_tokens' || error === 'invalid_request') {
      return report('idle', { reason: LIMIT_REASONS[error] });
    }
    return report('limited', { reason: LIMIT_REASONS[error] ?? 'Stopped by an API error' });
  }

  if (event === 'SessionEnd') {
    // /clear and /resume start a new session straight away.
    if (payload.reason === 'clear' || payload.reason === 'resume') return emit({});
    return report('offline', { reason: 'Exited' });
  }

  if (event === 'Stop') {
    // Continued turns (stop_hook_active) poll too: the hop cap prevents endless relays.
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
};

/** Translates each CLI's hook events into broker calls, keyed by the `--platform` flag. */
const PLATFORMS = new Map<string | undefined, PlatformHandler>([
  ['agy', handleAgy],
  ['claude', handleClaude],
]);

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
    const lineup = parseLineup(env.DEV_SQUAD_LINEUP) ?? DEFAULT_LINEUP;

    const handle = PLATFORMS.get(platform);
    // Await here, so that a failure is caught below.
    return handle ? await handle({ event, payload, socketPath, lineup, env, emit }) : emit({});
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
