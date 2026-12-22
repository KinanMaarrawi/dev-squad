import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildClaudeHookSettings } from '../hooks/claude-settings.js';
import { locateBinary } from '../shared/locate-binary.js';
import { buildDualAgentPrompt } from '../shared/protocol.js';
import { shellQuote } from '../shared/shell.js';
import type { EngineAdapter, LaunchContext } from './types.js';

function writeSessionConfigs(
  opts: LaunchContext,
  claudeVersion?: string,
): {
  mcpConfigPath: string;
  settingsPath: string;
  systemPromptPath: string;
} {
  const { agent, sessionDir } = opts;
  // Two Claude panes in one session must not share files.
  const prefix = agent === 'claude' ? 'claude' : 'claude-surface';
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });

  const mcpEntry = path.join(opts.distRoot, 'mcp', 'server.js');
  const hookEntry = path.join(opts.distRoot, 'hooks', 'handler.js');

  const mcpConfigPath = path.join(sessionDir, `${prefix}-mcp.json`);
  fs.writeFileSync(
    mcpConfigPath,
    `${JSON.stringify(
      {
        mcpServers: {
          'dev-squad': {
            command: opts.nodeBin,
            args: [mcpEntry, '--agent', agent],
            env: {
              DEV_SQUAD_SESSION_ID: opts.sessionId,
              DEV_SQUAD_SOCKET: opts.socketPath,
              DEV_SQUAD_AGENT: agent,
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
  const settingsPath = path.join(sessionDir, `${prefix}-settings.json`);
  fs.writeFileSync(
    settingsPath,
    `${JSON.stringify(
      buildClaudeHookSettings(hookCmdBase, claudeVersion),
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );

  const systemPromptPath = path.join(sessionDir, `${prefix}-system-prompt.md`);
  fs.writeFileSync(
    systemPromptPath,
    `${buildDualAgentPrompt(agent, opts.workspaceRoot, opts.lineup)}\n`,
    { mode: 0o600 },
  );

  return { mcpConfigPath, settingsPath, systemPromptPath };
}

function readVersion(binaryPath: string): string | undefined {
  const res = spawnSync(binaryPath, ['--version'], {
    encoding: 'utf8',
    timeout: 1500,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return res.status === 0 && res.stdout ? res.stdout.trim() : undefined;
}

export const claudeEngine: EngineAdapter = {
  id: 'claude',
  label: 'Claude Code',
  binary: 'claude',
  buildCommand(ctx) {
    const loc = locateBinary('claude');
    if (!loc.path) {
      throw new Error(
        'Claude Code (`claude`) binary not found. Tip: run `dev-squad twin` for Twin-AGY mode or `dev-squad demo`!',
      );
    }
    const cfg = writeSessionConfigs(ctx, readVersion(loc.path));
    return [
      shellQuote(loc.path),
      '--mcp-config',
      shellQuote(cfg.mcpConfigPath),
      '--settings',
      shellQuote(cfg.settingsPath),
      '--append-system-prompt-file',
      shellQuote(cfg.systemPromptPath),
    ].join(' ');
  },
};
