import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { brokerRequest, startBrokerServer } from '../broker/server.js';
import { runCockpitApp } from '../cockpit/app.js';
import {
  getBrokerSocketPath,
  getSessionDir,
  resolveActiveSession,
} from '../shared/paths.js';
import { executePlaybook } from '../shared/playbooks.js';
import {
  type AgentId,
  type DispatchTarget,
  type SquadLineup,
  buildDualAgentPrompt,
  getLineupProfiles,
} from '../shared/protocol.js';
import { TmuxController, buildTmuxEnv } from '../tmux/controller.js';
import { injectPromptIntoPane } from '../tmux/injector.js';
import { renderMissionControlHtml } from '../web/mission-control.js';
import { locateBinary } from './doctor.js';
import {
  installGlobalDevSquad,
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
  lineup: SquadLineup;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function slugifyRepoName(workspaceRoot: string): string {
  const base = path.basename(workspaceRoot) || 'repo';
  return base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'repo';
}

function writeClaudeSessionConfigs(opts: {
  sessionId: string;
  socketPath: string;
  workspaceRoot: string;
  lineup: SquadLineup;
  nodeBin: string;
  distRoot: string;
}): {
  mcpConfigPath: string;
  settingsPath: string;
  systemPromptPath: string;
} {
  const sessionDir = getSessionDir(opts.sessionId);
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });

  const mcpEntry = path.join(opts.distRoot, 'mcp', 'server.js');
  const hookEntry = path.join(opts.distRoot, 'hooks', 'handler.js');

  const mcpConfigPath = path.join(sessionDir, 'claude-mcp.json');
  fs.writeFileSync(
    mcpConfigPath,
    `${JSON.stringify(
      {
        mcpServers: {
          'dev-squad': {
            command: opts.nodeBin,
            args: [mcpEntry, '--agent', 'claude'],
            env: {
              DEV_SQUAD_SESSION_ID: opts.sessionId,
              DEV_SQUAD_SOCKET: opts.socketPath,
              DEV_SQUAD_AGENT: 'claude',
              DEV_SQUAD_LINEUP: opts.lineup,
            },
          },
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  const hookCmdBase = `${shellQuote(opts.nodeBin)} ${shellQuote(hookEntry)} --platform claude`;
  const settingsPath = path.join(sessionDir, 'claude-settings.json');
  fs.writeFileSync(
    settingsPath,
    `${JSON.stringify(
      {
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: 'command',
                  command: `${hookCmdBase} --event SessionStart`,
                },
              ],
            },
          ],
          UserPromptSubmit: [
            {
              hooks: [
                {
                  type: 'command',
                  command: `${hookCmdBase} --event UserPromptSubmit`,
                },
              ],
            },
          ],
          Stop: [
            {
              hooks: [
                {
                  type: 'command',
                  command: `${hookCmdBase} --event Stop`,
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  const systemPromptPath = path.join(sessionDir, 'claude-system-prompt.md');
  fs.writeFileSync(
    systemPromptPath,
    `${buildDualAgentPrompt('claude', opts.workspaceRoot, opts.lineup)}\n`,
    { mode: 0o600 },
  );

  return { mcpConfigPath, settingsPath, systemPromptPath };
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
  const shortId = crypto.randomBytes(4).toString('hex');
  const sessionId = `sq-${shortId}`;
  const repoSlug = slugifyRepoName(workspaceRoot);
  const tmuxSessionName = `dev-squad-${repoSlug}-${shortId}`;
  const socketPath = getBrokerSocketPath(sessionId);

  const nodeBin = resolvePinnedNodeBinary();
  const distRoot = resolveDistRoot();
  const cliEntry = path.join(distRoot, 'cli', 'index.js');

  // Ensure Antigravity plugin is installed when launching real agy panes
  if (options.lineup === 'claude+agy' || options.lineup === 'twin-agy') {
    const agyPluginJson = path.join(
      process.env.HOME || '',
      '.gemini',
      'config',
      'plugins',
      'dev-squad',
      'plugin.json',
    );
    if (!fs.existsSync(agyPluginJson) && !options.leftCmdOverride && !options.rightCmdOverride) {
      installGlobalDevSquad({ distRoot, nodeBinary: nodeBin });
    }
  }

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

  let leftExec: string;
  let rightExec: string;

  if (options.leftCmdOverride && options.rightCmdOverride) {
    leftExec = options.leftCmdOverride;
    rightExec = options.rightCmdOverride;
  } else if (options.lineup === 'demo') {
    leftExec = `${shellQuote(nodeBin)} ${shellQuote(cliEntry)} _sim --agent claude --session-id ${shellQuote(sessionId)}`;
    rightExec = `${shellQuote(nodeBin)} ${shellQuote(cliEntry)} _sim --agent gemini --session-id ${shellQuote(sessionId)}`;
  } else if (options.lineup === 'twin-agy') {
    const agyLoc = locateBinary('agy');
    if (!agyLoc.found || !agyLoc.path) {
      throw new Error(
        'Antigravity (`agy`) binary not found. Run `dev-squad demo` for simulated mode.',
      );
    }
    leftExec = `${shellQuote(agyLoc.path)} --no-server`;
    rightExec = `${shellQuote(agyLoc.path)} --no-server`;
  } else {
    // claude+agy
    const claudeLoc = locateBinary('claude');
    const agyLoc = locateBinary('agy');
    if (!claudeLoc.found || !claudeLoc.path) {
      throw new Error(
        'Claude Code (`claude`) binary not found. Tip: run `dev-squad twin` for Twin-AGY mode or `dev-squad demo`!',
      );
    }
    if (!agyLoc.found || !agyLoc.path) {
      throw new Error(
        'Antigravity (`agy`) binary not found. Run `dev-squad demo` for simulated mode.',
      );
    }

    const claudeCfg = writeClaudeSessionConfigs({
      sessionId,
      socketPath,
      workspaceRoot,
      lineup: options.lineup,
      nodeBin,
      distRoot,
    });

    leftExec = [
      shellQuote(claudeLoc.path),
      '--mcp-config',
      shellQuote(claudeCfg.mcpConfigPath),
      '--settings',
      shellQuote(claudeCfg.settingsPath),
      '--append-system-prompt-file',
      shellQuote(claudeCfg.systemPromptPath),
    ].join(' ');
    rightExec = `${shellQuote(agyLoc.path)} --no-server`;
  }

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

  const profiles = getLineupProfiles(options.lineup);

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

  // Record pane IDs so _cockpit knows exact pane targets immediately
  const panesFile = path.join(getSessionDir(sessionId), 'panes.json');
  fs.mkdirSync(getSessionDir(sessionId), { recursive: true, mode: 0o700 });
  fs.writeFileSync(panesFile, `${JSON.stringify(panes, null, 2)}\n`, {
    mode: 0o600,
  });

  // Wait up to 3.5s for the embedded Broker inside _cockpit to come online
  let webUrl: string | undefined;
  for (let i = 0; i < 70; i++) {
    if (resolveActiveSession({ sessionId, socketPath })) {
      try {
        const snap = await brokerRequest<{ webUrl?: string }>(
          socketPath,
          'GET',
          '/snapshot',
          undefined,
          500,
        );
        webUrl = snap.webUrl;
        break;
      } catch {
        // retry
      }
    }
    await sleep(50);
  }

  if (options.attach) {
    if (webUrl) {
      console.log(`◆ Flight Deck Web Mission Control: ${webUrl}`);
    }
    tmux.attachInteractive();
  }

  return {
    sessionId,
    tmuxSessionName,
    socketPath,
    webUrl,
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
  const tmux = new TmuxController(opts.tmuxSessionName, opts.tmuxSocketName);

  const readPaneIds = (): { claude: string; gemini: string; cockpit: string } | null => {
    const panesFile = path.join(getSessionDir(opts.sessionId), 'panes.json');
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
  ): Promise<void> => {
    const panes = readPaneIds();
    if (!panes) return;
    const targets: AgentId[] =
      target === 'both' ? ['claude', 'gemini'] : [target];
    for (const agent of targets) {
      await injectPromptIntoPane({
        paneId: panes[agent],
        text,
        tmuxSocketName: opts.tmuxSocketName,
        bracketed: true,
      });
    }
  };

  const broker = await startBrokerServer({
    sessionId: opts.sessionId,
    workspaceRoot: opts.workspaceRoot,
    tmuxSessionName: opts.tmuxSessionName,
    lineup: opts.lineup,
    maxHops: opts.maxHops,
    conserveClaude: opts.conserveClaude,
    enableWebPort: opts.enableWebPort,
    renderWebUi: renderMissionControlHtml,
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
      await dispatchToPane(target, text);
    },
    onPlaybookTrigger: async ({ playbook, arg }) => {
      return executePlaybook(
        {
          socketPath: getBrokerSocketPath(opts.sessionId),
          dispatchToAgent: dispatchToPane,
        },
        playbook,
        arg,
      );
    },
  });

  let shuttingDown = false;
  const cleanShutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await broker.close();
    tmux.killSession();
  };

  process.on('SIGTERM', () => {
    void cleanShutdown().then(() => process.exit(0));
  });
  process.on('SIGHUP', () => {
    void cleanShutdown().then(() => process.exit(0));
  });

  await runCockpitApp({
    socketPath: broker.socketPath,
    dispatchPrompt: dispatchToPane,
    focusPane: (paneTarget) => {
      const panes = readPaneIds();
      if (!panes) return false;
      try {
        const sockArgs = opts.tmuxSocketName ? ['-L', opts.tmuxSocketName] : [];
        const paneId = panes[paneTarget];
        tmux.setPaneTitle(paneId, paneTarget);
        const controller = new TmuxController(
          opts.tmuxSessionName,
          opts.tmuxSocketName,
        );
        void sockArgs;
        // Direct select-pane by paneId
        return controllerSelectPane(paneId, opts.tmuxSocketName);
      } catch {
        return false;
      }
    },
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
