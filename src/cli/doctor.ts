import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getBrokerSocketPath, getRuntimeDir, getStateRoot } from '../shared/paths.js';

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

export function locateBinary(name: string): {
  found: boolean;
  path?: string;
  danglingSymlink?: boolean;
} {
  const candidates: string[] = [];
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, name));
  }
  const home = os.homedir();
  candidates.push(
    path.join(home, '.local', 'bin', name),
    path.join(home, '.claude', 'local', name),
    path.join('/usr/local/bin', name),
    path.join('/usr/bin', name),
  );

  let firstDanglingSymlink: string | undefined;

  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return { found: true, path: candidate };
      }
    } catch {
      try {
        const lstat = fs.lstatSync(candidate);
        if (lstat.isSymbolicLink() && !firstDanglingSymlink) {
          firstDanglingSymlink = candidate;
        }
      } catch {
        // continue
      }
    }
  }
  if (firstDanglingSymlink) {
    return { found: true, path: firstDanglingSymlink, danglingSymlink: true };
  }
  return { found: false };
}

/**
 * Opens a local 0600 HTML launcher file in the user's browser without putting any secret login
 * ticket in command-line arguments (which are world-readable via `ps`).
 */
export function openLocalLauncher(launcherPath: string): boolean {
  if (process.env.DEV_SQUAD_NO_BROWSER === '1') {
    return false;
  }
  try {
    if (process.platform === 'darwin') {
      const openBin = locateBinary('open');
      if (!openBin.found || !openBin.path) return false;
      const child = spawn(openBin.path, [launcherPath], {
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', () => {});
      child.unref();
      return true;
    }
    if (process.platform === 'linux') {
      if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        return false;
      }
      const xdgBin = locateBinary('xdg-open');
      if (!xdgBin.found || !xdgBin.path) return false;
      const child = spawn(xdgBin.path, [launcherPath], {
        detached: true,
        stdio: 'ignore',
      });
      child.on('error', () => {});
      child.unref();
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function runDoctor(homeDir = os.homedir()): DoctorReport {
  const checks: DoctorCheck[] = [];

  // 1. Node.js >= 22
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({
    name: 'Node.js Runtime',
    status: major >= 22 ? 'ok' : 'fail',
    detail: `v${process.versions.node} (${process.execPath})`,
  });

  // 2. tmux
  const tmuxLoc = locateBinary('tmux');
  if (tmuxLoc.found && tmuxLoc.path) {
    const ver = spawnSync(tmuxLoc.path, ['-V'], { encoding: 'utf8' });
    checks.push({
      name: 'tmux Multiplexer',
      status: ver.status === 0 ? 'ok' : 'fail',
      detail:
        ver.status === 0
          ? `${ver.stdout.trim()} (${tmuxLoc.path})`
          : `Failed running ${tmuxLoc.path} -V`,
    });
  } else {
    checks.push({
      name: 'tmux Multiplexer',
      status: 'fail',
      detail: 'tmux not found in PATH',
    });
  }

  // 3. Antigravity (agy)
  const agyLoc = locateBinary('agy');
  checks.push({
    name: 'Antigravity CLI (agy)',
    status: agyLoc.found ? 'ok' : 'warn',
    detail: agyLoc.found
      ? `${agyLoc.path}${agyLoc.danglingSymlink ? ' (symlink present)' : ''}`
      : 'Not found in PATH (use `dev-squad demo` for simulated mode)',
  });

  // 4. Claude Code (claude)
  const claudeLoc = locateBinary('claude');
  checks.push({
    name: 'Claude Code CLI (claude)',
    status: claudeLoc.found ? 'ok' : 'warn',
    detail: claudeLoc.found
      ? `${claudeLoc.path}${
          claudeLoc.danglingSymlink
            ? ' (symlink present; target hidden by current sandbox)'
            : ''
        }`
      : 'Not found (you can still run `dev-squad --twin-agy` or `dev-squad demo`)',
  });

  // 5. Unix domain socket path length (< 108 bytes on Linux)
  const sampleSocket = getBrokerSocketPath('sq-12345678');
  const byteLen = Buffer.byteLength(sampleSocket, 'utf8');
  checks.push({
    name: 'Unix Socket Runtime Dir',
    status: byteLen < 104 ? 'ok' : 'fail',
    detail: `${getRuntimeDir()} (sample path ${byteLen}/108 bytes)`,
  });

  // 6. Session state directory
  try {
    const stateRoot = getStateRoot();
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    checks.push({
      name: 'Session State Store',
      status: 'ok',
      detail: stateRoot,
    });
  } catch (err) {
    checks.push({
      name: 'Session State Store',
      status: 'fail',
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 7. Antigravity Plugin registration
  const geminiConfigRoot = path.join(homeDir, '.gemini', 'config');
  const pluginDir = path.join(geminiConfigRoot, 'plugins', 'dev-squad');
  const mcpConfigPath = path.join(pluginDir, 'mcp_config.json');
  const hasPluginFiles =
    fs.existsSync(path.join(pluginDir, 'plugin.json')) &&
    fs.existsSync(mcpConfigPath) &&
    fs.existsSync(path.join(pluginDir, 'hooks.json'));

  let pluginStatus: 'ok' | 'warn' = hasPluginFiles ? 'ok' : 'warn';
  let pluginDetail = hasPluginFiles
    ? pluginDir
    : 'Not installed yet (run `dev-squad install` or `npm run install:global`)';

  if (hasPluginFiles) {
    try {
      const mcpRaw = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8')) as {
        mcpServers?: {
          'dev-squad'?: { command?: string; args?: string[] };
        };
      };
      const srv = mcpRaw.mcpServers?.['dev-squad'];
      if (
        !srv?.command ||
        !fs.existsSync(srv.command) ||
        !srv.args?.[0] ||
        !fs.existsSync(srv.args[0])
      ) {
        pluginStatus = 'warn';
        pluginDetail = `${pluginDir} (stale binary/script path — re-run \`dev-squad install\`)`;
      }
      const cfgPath = path.join(geminiConfigRoot, 'config.json');
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
          plugins?: { 'dev-squad'?: { enabled?: boolean } };
        };
        if (cfg.plugins?.['dev-squad']?.enabled === false) {
          pluginStatus = 'warn';
          pluginDetail = `${pluginDir} (disabled in config.json — re-run \`dev-squad install\`)`;
        }
      }
    } catch {
      pluginStatus = 'warn';
      pluginDetail = `${pluginDir} (malformed config — re-run \`dev-squad install\`)`;
    }
  }

  checks.push({
    name: 'Antigravity dev-squad Plugin',
    status: pluginStatus,
    detail: pluginDetail,
  });

  // 8. Global wrapper
  const wrapperPath = path.join(homeDir, '.local', 'bin', 'dev-squad');
  let wrapperStatus: 'ok' | 'warn' = fs.existsSync(wrapperPath) ? 'ok' : 'warn';
  let wrapperDetail = fs.existsSync(wrapperPath)
    ? wrapperPath
    : 'Not installed yet (run `dev-squad install` or `npm run install:global`)';

  if (wrapperStatus === 'ok') {
    try {
      const firstLine = fs.readFileSync(wrapperPath, 'utf8').split('\n')[0] ?? '';
      if (firstLine.startsWith('#!')) {
        const shebangBin = firstLine.slice(2).trim();
        if (shebangBin && !fs.existsSync(shebangBin)) {
          wrapperStatus = 'warn';
          wrapperDetail = `${wrapperPath} (pinned Node ${shebangBin} missing — re-run \`dev-squad install\`)`;
        }
      }
    } catch {
      // ignore
    }
  }

  checks.push({
    name: 'Global CLI Wrapper',
    status: wrapperStatus,
    detail: wrapperDetail,
  });

  const ok = checks.every((c) => c.status !== 'fail');
  return { ok, checks };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push('dev-squad doctor');
  lines.push('────────────────────────────────────────────────────────');
  for (const c of report.checks) {
    const icon =
      c.status === 'ok'
        ? '\x1b[32m✓\x1b[0m'
        : c.status === 'warn'
          ? '\x1b[33m!\x1b[0m'
          : '\x1b[31m✗\x1b[0m';
    lines.push(`  ${icon} ${c.name.padEnd(28)} ${c.detail}`);
  }
  lines.push('────────────────────────────────────────────────────────');
  lines.push(
    report.ok
      ? '\x1b[32mReady!\x1b[0m Launch with `dev-squad`, `dev-squad twin` (zero Claude tokens), or `dev-squad demo`.'
      : '\x1b[31mAction needed:\x1b[0m Fix failing [✗] checks above before launching.',
  );
  return lines.join('\n');
}
