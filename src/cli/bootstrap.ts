import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { brokerRequest, startBrokerServer } from '../broker/server.js';
import { runCockpitApp } from '../cockpit/app.js';
import { ENGINES } from '../engines/index.js';
import {
  getBrokerSocketPath,
  getSessionDir,
  resolveActiveSession,
} from '../shared/paths.js';
import { shellQuote } from '../shared/shell.js';
import { executePlaybook } from '../shared/playbooks.js';
import {
  type AgentId,
  type DispatchTarget,
  type SquadLineup,
  type WakeResult,
  getLineupProfiles,
} from '../shared/protocol.js';
import { TmuxController, buildTmuxEnv } from '../tmux/controller.js';
import { injectPromptIntoPane, probePane } from '../tmux/injector.js';
import { renderMissionControlHtml } from '../web/mission-control.js';
import {
  resolveDistRoot,
  resolvePinnedNodeBinary,
} from './installer.js';

export interface LaunchOptions {
  workspaceRoot: string;
  lineup: SquadLineup;
  maxHops: number;
  conserveClaude: boolean;
  enableWeb: boolean;
  webPort?: number;
  attach: boolean;
  tmuxSocketName?: string;
  leftCmdOverride?: string;
  rightCmdOverride?: string;
}

export interface LaunchedSessionInfo {
  sessionId: string;
  tmuxSessionName: string;
  socketPath: string;
  webUrl?: string;
  webLoginUrl?: string;
  lineup: SquadLineup;
}

function slugifyRepoName(workspaceRoot: string): string {
  const base = path.basename(workspaceRoot) || 'repo';
  return base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'repo';
}

function wrapWithSocketWaitAndEnv(
  envVars: Record<string, string>,
  socketPath: string,
  innerCommand: string,
): string {
  const exports = Object.entries(envVars)
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
    .join(' ');
  const waitLoop = `i=0; while [ ! -S ${shellQuote(socketPath)} ] && [ $i -lt 40 ]; do sleep 0.05; i=$((i+1)); done`;
  return `export ${exports}; ${waitLoop}; exec ${innerCommand}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function launchSquadSession(
  options: LaunchOptions,
): Promise<LaunchedSessionInfo> {
  const workspaceRoot = fs.realpathSync(options.workspaceRoot);
  const existing = resolveActiveSession({ workspaceRoot });
  if (existing) {
    console.error(
      `\x1b[33m⚠ Note:\x1b[0m session ${existing.sessionId} is already active in this workspace (use \`dev-squad attach\` or \`dev-squad stop\`).`,
    );
  }

  const shortId = crypto.randomBytes(4).toString('hex');
  const sessionId = `sq-${shortId}`;
  const repoSlug = slugifyRepoName(workspaceRoot);
  const tmuxSessionName = `dev-squad-${repoSlug}-${shortId}`;
  const socketPath = getBrokerSocketPath(sessionId);

  const nodeBin = resolvePinnedNodeBinary();
  const distRoot = resolveDistRoot();
  const cliEntry = path.join(distRoot, 'cli', 'index.js');

  const baseEnv: Record<string, string> = {
    DEV_SQUAD_SESSION_ID: sessionId,
    DEV_SQUAD_SOCKET: socketPath,
    DEV_SQUAD_LINEUP: options.lineup,
    ...(process.env.DEV_SQUAD_STATE_DIR
      ? { DEV_SQUAD_STATE_DIR: process.env.DEV_SQUAD_STATE_DIR }
      : {}),
    ...(process.env.DEV_SQUAD_RUNTIME_DIR
      ? { DEV_SQUAD_RUNTIME_DIR: process.env.DEV_SQUAD_RUNTIME_DIR }
      : {}),
    ...(process.env.DEV_SQUAD_SIM_FAST
      ? { DEV_SQUAD_SIM_FAST: process.env.DEV_SQUAD_SIM_FAST }
      : {}),
  };

  const profiles = getLineupProfiles(options.lineup);
  const buildAgentCommand = (agent: AgentId): string =>
    ENGINES[profiles[agent].engine].buildCommand({
      agent,
      sessionId,
      sessionDir: getSessionDir(sessionId),
      socketPath,
      workspaceRoot,
      lineup: options.lineup,
      nodeBin,
      distRoot,
    });
  const leftExec = options.leftCmdOverride ?? buildAgentCommand('claude');
  const rightExec = options.rightCmdOverride ?? buildAgentCommand('gemini');

  const leftCommand = wrapWithSocketWaitAndEnv(
    { ...baseEnv, DEV_SQUAD_AGENT: 'claude' },
    socketPath,
    leftExec,
  );
  const rightCommand = wrapWithSocketWaitAndEnv(
    { ...baseEnv, DEV_SQUAD_AGENT: 'gemini' },
    socketPath,
    rightExec,
  );

  const cockpitArgs = [
    shellQuote(nodeBin),
    shellQuote(cliEntry),
    '_cockpit',
    '--session-id',
    shellQuote(sessionId),
    '--workspace',
    shellQuote(workspaceRoot),
    '--tmux-session',
    shellQuote(tmuxSessionName),
    '--lineup',
    shellQuote(options.lineup),
    '--max-hops',
    String(options.maxHops),
    ...(options.conserveClaude ? ['--conserve'] : []),
    ...(options.enableWeb
      ? [
          '--web-port',
          String(options.webPort !== undefined ? options.webPort : 0),
        ]
      : ['--no-web']),
    ...(options.tmuxSocketName
      ? ['--tmux-socket', shellQuote(options.tmuxSocketName)]
      : []),
  ].join(' ');

  const cockpitEnvExports = Object.entries(baseEnv)
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
    .join(' ');

  const tmux = new TmuxController(tmuxSessionName, options.tmuxSocketName);
  const panes = tmux.createThreePaneLayout({
    sessionName: tmuxSessionName,
    workspaceRoot,
    leftCommand,
    rightCommand,
    cockpitCommand: `export ${cockpitEnvExports}; exec ${cockpitArgs}`,
    leftTitle: `[${profiles.claude.badge}] ${profiles.claude.displayName} — ${profiles.claude.roleTitle}`,
    rightTitle: `[${profiles.gemini.badge}] ${profiles.gemini.displayName} — ${profiles.gemini.roleTitle}`,
    cockpitTitle: `DEV-SQUAD COCKPIT · ${options.lineup.toUpperCase()}`,
    tmuxSocketName: options.tmuxSocketName,
  });

  // Record pane IDs (and isolated tmux socket if used) so _cockpit and `dev-squad stop` know exact targets
  const sessionDir = getSessionDir(sessionId);
  const panesFile = path.join(sessionDir, 'panes.json');
  const startupErrorFile = path.join(sessionDir, 'startup-error.txt');
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    panesFile,
    `${JSON.stringify(
      {
        ...panes,
        ...(options.tmuxSocketName
          ? { tmuxSocketName: options.tmuxSocketName }
          : {}),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  // Wait up to 4s for the embedded Broker inside _cockpit to come online
  let webUrl: string | undefined;
  let brokerReady = false;
  for (let i = 0; i < 80; i++) {
    if (fs.existsSync(startupErrorFile)) {
      const reason = fs.readFileSync(startupErrorFile, 'utf8').trim();
      tmux.killSession();
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // ignore
      }
      throw new Error(`Failed starting dev-squad broker: ${reason}`);
    }
    if (resolveActiveSession({ sessionId, socketPath })) {
      try {
        const snap = await brokerRequest<{ webUrl?: string }>(
          socketPath,
          'GET',
          '/snapshot',
          undefined,
          500,
        );
        if (!options.enableWeb || Boolean(snap.webUrl)) {
          webUrl = snap.webUrl;
          brokerReady = true;
          break;
        }
      } catch {
        // retry while socket initializes
      }
    }
    await sleep(50);
  }

  if (!brokerReady) {
    const fileReason = fs.existsSync(startupErrorFile)
      ? fs.readFileSync(startupErrorFile, 'utf8').trim()
      : '';
    const paneTail = tmux
      .capturePane(panes.cockpit)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-3)
      .join(' | ');
    tmux.killSession();
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // ignore
    }
    throw new Error(
      `Failed starting dev-squad broker: ${
        fileReason || paneTail || 'timed out waiting for broker socket'
      }`,
    );
  }

  let webLoginUrl: string | undefined;
  if (webUrl) {
    const loginResp = await brokerRequest<{
      url: string;
      expiresAt: string;
      launcherPath: string;
    }>(socketPath, 'GET', '/web/login-url', undefined, 500).catch(() => null);
    webLoginUrl = loginResp?.url;
  }

  if (options.attach) {
    if (webLoginUrl) {
      console.log(
        `◆ Flight Deck sign-in link (single-use, 5m): ${webLoginUrl}`,
      );
    }
    tmux.attachInteractive();
  }

  return {
    sessionId,
    tmuxSessionName,
    socketPath,
    webUrl,
    webLoginUrl,
    lineup: options.lineup,
  };
}

export async function runEmbeddedCockpitHost(opts: {
  sessionId: string;
  workspaceRoot: string;
  tmuxSessionName: string;
  lineup: SquadLineup;
  maxHops: number;
  conserveClaude: boolean;
  enableWebPort?: number | boolean;
  tmuxSocketName?: string;
}): Promise<void> {
  if (!/^[a-zA-Z0-9_-]+$/.test(opts.sessionId)) {
    throw new Error(`Invalid sessionId "${opts.sessionId}"`);
  }

  const tmux = new TmuxController(opts.tmuxSessionName, opts.tmuxSocketName);
  const sessionDir = getSessionDir(opts.sessionId);

  const readPaneIds = (): { claude: string; gemini: string; cockpit: string } | null => {
    const panesFile = path.join(sessionDir, 'panes.json');
    try {
      return JSON.parse(fs.readFileSync(panesFile, 'utf8')) as {
        claude: string;
        gemini: string;
        cockpit: string;
      };
    } catch {
      return null;
    }
  };

  const dispatchToPane = async (
    target: DispatchTarget,
    text: string,
  ): Promise<WakeResult> => {
    const panes = readPaneIds();
    if (!panes) {
      return { delivered: false, reason: 'tmux pane map not ready yet' };
    }
    const targets: AgentId[] =
      target === 'both' ? ['claude', 'gemini'] : [target];
    const failures: string[] = [];
    for (const agent of targets) {
      const res = await injectPromptIntoPane({
        paneId: panes[agent],
        text,
        tmuxSocketName: opts.tmuxSocketName,
        bracketed: true,
      });
      if (!res.delivered) {
        failures.push(`${agent}: ${res.reason ?? 'pane delivery failed'}`);
      }
    }
    if (failures.length > 0) {
      return { delivered: false, reason: failures.join('; ') };
    }
    return { delivered: true };
  };

  let shuttingDown = false;
  const cleanShutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await broker.close();
    } finally {
      tmux.killSession();
    }
  };

  let broker!: Awaited<ReturnType<typeof startBrokerServer>>;
  try {
    broker = await startBrokerServer({
      sessionId: opts.sessionId,
      workspaceRoot: opts.workspaceRoot,
      tmuxSessionName: opts.tmuxSessionName,
      lineup: opts.lineup,
      maxHops: opts.maxHops,
      conserveClaude: opts.conserveClaude,
      enableWebPort: opts.enableWebPort,
      renderWebUi: renderMissionControlHtml,
      onProbeAgent: async (agent) => {
        const panes = readPaneIds();
        if (!panes) return { state: 'unknown' };
        return probePane(panes[agent], opts.tmuxSocketName);
      },
      onWakeAgent: async (wakeReq) => {
        const panes = readPaneIds();
        if (!panes) {
          return { delivered: false, reason: 'tmux pane map not ready yet' };
        }
        return injectPromptIntoPane({
          paneId: panes[wakeReq.target],
          text: wakeReq.prompt,
          tmuxSocketName: opts.tmuxSocketName,
          bracketed: true,
        });
      },
      onUserDispatch: async ({ target, text }) => {
        return dispatchToPane(target, text);
      },
      onEndSession: cleanShutdown,
      onPlaybookTrigger: async ({ playbook, arg }) => {
        return executePlaybook(
          {
            socketPath: getBrokerSocketPath(opts.sessionId),
            dispatchToAgent: (target, text) =>
              broker.dispatchPrompt(target, text),
          },
          playbook,
          arg,
        );
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(sessionDir, 'startup-error.txt'), `${msg}\n`, {
        mode: 0o600,
      });
    } catch {
      // ignore secondary write errors
    }
    try {
      fs.unlinkSync(getBrokerSocketPath(opts.sessionId));
    } catch {
      // ignore
    }
    throw err;
  }

  process.on('SIGTERM', () => {
    void cleanShutdown().then(() => process.exit(0));
  });
  process.on('SIGHUP', () => {
    void cleanShutdown().then(() => process.exit(0));
  });

  await runCockpitApp({
    socketPath: broker.socketPath,
    dispatchPrompt: (target, text) => broker.dispatchPrompt(target, text),
    focusPane: (paneTarget) => {
      const panes = readPaneIds();
      if (!panes) return false;
      return controllerSelectPane(panes[paneTarget], opts.tmuxSocketName);
    },
    detach: () => tmux.detachClients(),
    onQuit: cleanShutdown,
  });
}

function controllerSelectPane(paneId: string, tmuxSocketName?: string): boolean {
  try {
    const args = [
      ...(tmuxSocketName ? ['-L', tmuxSocketName] : []),
      'select-pane',
      '-t',
      paneId,
    ];
    return spawnSync('tmux', args, {
      stdio: 'ignore',
      env: buildTmuxEnv(tmuxSocketName),
    }).status === 0;
  } catch {
    return false;
  }
}
