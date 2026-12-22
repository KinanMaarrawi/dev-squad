import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getRuntimeDir } from '../shared/paths.js';
import type { AgentId } from '../shared/protocol.js';

export function buildTmuxEnv(tmuxSocketName?: string): NodeJS.ProcessEnv {
  if (!tmuxSocketName) return process.env;
  const dir = path.join(getRuntimeDir(), 'tmux');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // ignore
  }
  return { ...process.env, TMUX_TMPDIR: dir };
}

export interface TmuxWorkspaceSpec {
  sessionName: string;
  workspaceRoot: string;
  leftCommand: string;
  rightCommand: string;
  cockpitCommand: string;
  leftTitle: string;
  rightTitle: string;
  cockpitTitle: string;
  tmuxSocketName?: string;
  width?: number;
  height?: number;
}

export interface TmuxPaneIds {
  claude: string;
  gemini: string;
  cockpit: string;
}

export class TmuxController {
  readonly sessionName: string;
  readonly tmuxSocketName?: string;
  private panes?: TmuxPaneIds;
  private windowTarget?: string;

  constructor(sessionName: string, tmuxSocketName?: string) {
    this.sessionName = sessionName;
    this.tmuxSocketName = tmuxSocketName;
  }

  private socketArgs(): string[] {
    return this.tmuxSocketName ? ['-L', this.tmuxSocketName] : [];
  }

  private exec(args: string[]): string {
    return execFileSync('tmux', [...this.socketArgs(), ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildTmuxEnv(this.tmuxSocketName),
    }).trim();
  }

  createThreePaneLayout(spec: TmuxWorkspaceSpec): TmuxPaneIds {
    try {
      return this.buildLayout(spec);
    } catch (err) {
      // Never leave agents running in a half-built session.
      this.killSession();
      throw err;
    }
  }

  private buildLayout(spec: TmuxWorkspaceSpec): TmuxPaneIds {
    const cols = String(spec.width ?? 160);
    const rows = String(spec.height ?? 48);

    // 1. Top-left pane (claude / alpha slot)
    const claudePaneId = this.exec([
      'new-session',
      '-d',
      '-P',
      '-F',
      '#{pane_id}',
      '-s',
      this.sessionName,
      '-c',
      spec.workspaceRoot,
      '-x',
      cols,
      '-y',
      rows,
      spec.leftCommand,
    ]);

    // Address the window by pane id: its index depends on the user's base-index.
    this.windowTarget = claudePaneId;

    // 2. Top-right pane (gemini / omega slot)
    const geminiPaneId = this.exec([
      'split-window',
      '-h',
      '-P',
      '-F',
      '#{pane_id}',
      '-t',
      claudePaneId,
      '-c',
      spec.workspaceRoot,
      spec.rightCommand,
    ]);

    // 3. Full-width bottom pane (Squad Cockpit)
    const cockpitPaneId = this.exec([
      'split-window',
      '-v',
      '-f',
      '-l',
      '34%',
      '-P',
      '-F',
      '#{pane_id}',
      '-t',
      claudePaneId,
      '-c',
      spec.workspaceRoot,
      spec.cockpitCommand,
    ]);

    // Configure session-scoped ergonomics (never alters global tmux defaults)
    this.safeSetOption('mouse', 'on');
    // Allow modified keys (Ctrl+Backspace, Ctrl+Delete, Ctrl+Arrow) to reach the Cockpit pane
    this.safeSetOption('extended-keys', 'on');
    this.safeSetOption('status', 'on');
    this.safeSetOption('status-style', 'bg=#11141a,fg=#a5b0bf');
    this.safeSetOption(
      'status-left',
      ' #[fg=#4fd1c5,bold]DEV-SQUAD#[default] #[fg=#6d7888]│#[default] ',
    );
    // The tmux default of 40 columns cuts the hint off before "/exit".
    this.safeSetOption('status-right-length', '60');
    this.safeSetOption(
      'status-right',
      ' #[fg=#6d7888]Click any pane · Drag borders · /exit to end#[default] ',
    );
    this.safeSetWindowOption('pane-border-status', 'top');
    this.safeSetWindowOption(
      'pane-border-format',
      ' #[bold]#{pane_title}#[default] ',
    );
    this.safeSetWindowOption('pane-border-style', 'fg=#2a313d');
    this.safeSetWindowOption('pane-active-border-style', 'fg=#4fd1c5');

    this.setPaneTitle(claudePaneId, spec.leftTitle);
    this.setPaneTitle(geminiPaneId, spec.rightTitle);
    this.setPaneTitle(cockpitPaneId, spec.cockpitTitle);

    this.exec(['select-pane', '-t', cockpitPaneId]);

    this.panes = {
      claude: claudePaneId,
      gemini: geminiPaneId,
      cockpit: cockpitPaneId,
    };
    return { ...this.panes };
  }

  getPanes(): TmuxPaneIds | undefined {
    return this.panes ? { ...this.panes } : undefined;
  }

  setPaneTitle(paneId: string, title: string): void {
    try {
      this.exec(['select-pane', '-t', paneId, '-T', title]);
    } catch {
      // ignore if pane closed
    }
  }

  focusPane(target: AgentId | 'cockpit'): boolean {
    if (!this.panes) return false;
    const paneId = this.panes[target];
    try {
      this.exec(['select-pane', '-t', paneId]);
      return true;
    } catch {
      return false;
    }
  }

  hasSession(): boolean {
    const res = spawnSync(
      'tmux',
      [...this.socketArgs(), 'has-session', '-t', this.sessionName],
      { stdio: 'ignore', env: buildTmuxEnv(this.tmuxSocketName) },
    );
    return res.status === 0;
  }

  capturePane(paneId: string): string {
    try {
      return this.exec(['capture-pane', '-p', '-t', paneId]);
    } catch {
      return '';
    }
  }

  attachInteractive(): number {
    const isInsideTmux = Boolean(process.env.TMUX) && !this.tmuxSocketName;
    const cmdArgs = isInsideTmux
      ? [...this.socketArgs(), 'switch-client', '-t', this.sessionName]
      : [...this.socketArgs(), 'attach-session', '-t', this.sessionName];

    // Ending the session should return the user to their own tmux session, not drop them out of it.
    if (isInsideTmux) this.safeSetOption('detach-on-destroy', 'off');

    const res = spawnSync('tmux', cmdArgs, {
      stdio: 'inherit',
      env: buildTmuxEnv(this.tmuxSocketName),
    });
    if (!isInsideTmux && res.status === 0) {
      console.log(
        this.hasSession()
          ? '◆ Session still running. `dev-squad attach` returns to it; `dev-squad exit` ends it.'
          : '◆ Session ended.',
      );
    }
    return res.status ?? 0;
  }

  /** Disconnects every terminal; one that came from another tmux session goes back to it. */
  detachClients(): boolean {
    try {
      const clients = this.exec([
        'list-clients',
        '-t',
        this.sessionName,
        '-F',
        '#{client_name}\t#{client_last_session}',
      ])
        .split('\n')
        .filter(Boolean);
      for (const line of clients) {
        const [name = '', previous] = line.split('\t');
        if (previous) {
          try {
            this.exec(['switch-client', '-c', name, '-t', `=${previous}`]);
            continue;
          } catch {
            // that session is gone: detach instead
          }
        }
        this.exec(['detach-client', '-t', name]);
      }
      return clients.length > 0;
    } catch {
      return false;
    }
  }

  killSession(): void {
    spawnSync(
      'tmux',
      [...this.socketArgs(), 'kill-session', '-t', this.sessionName],
      { stdio: 'ignore', env: buildTmuxEnv(this.tmuxSocketName) },
    );
  }

  killServerIfIsolated(): void {
    if (!this.tmuxSocketName) return;
    spawnSync('tmux', ['-L', this.tmuxSocketName, 'kill-server'], {
      stdio: 'ignore',
      env: buildTmuxEnv(this.tmuxSocketName),
    });
  }

  private safeSetOption(key: string, value: string): void {
    try {
      this.exec(['set-option', '-t', this.sessionName, key, value]);
    } catch {
      // ignore unsupported option on older tmux versions
    }
  }

  private safeSetWindowOption(key: string, value: string): void {
    try {
      this.exec([
        'set-window-option',
        '-t',
        this.windowTarget ?? this.sessionName,
        key,
        value,
      ]);
    } catch {
      // ignore unsupported window option
    }
  }
}
