import { spawnSync } from 'node:child_process';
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

  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        return { found: true, path: candidate };
      }
    } catch {
      try {
        const lstat = fs.lstatSync(candidate);
        if (lstat.isSymbolicLink()) {
          return { found: true, path: candidate, danglingSymlink: true };
        }
      } catch {
        // continue
      }
    }
  }
  return { found: false };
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
  const pluginDir = path.join(
    homeDir,
    '.gemini',
    'config',
    'plugins',
    'dev-squad',
  );
  const hasPluginFiles =
    fs.existsSync(path.join(pluginDir, 'plugin.json')) &&
    fs.existsSync(path.join(pluginDir, 'mcp_config.json')) &&
    fs.existsSync(path.join(pluginDir, 'hooks.json'));
  checks.push({
    name: 'Antigravity dev-squad Plugin',
    status: hasPluginFiles ? 'ok' : 'warn',
    detail: hasPluginFiles
      ? pluginDir
      : 'Not installed yet (run `dev-squad install` or `npm run install:global`)',
  });

  // 8. Global wrapper
  const wrapperPath = path.join(homeDir, '.local', 'bin', 'dev-squad');
  checks.push({
    name: 'Global CLI Wrapper',
    status: fs.existsSync(wrapperPath) ? 'ok' : 'warn',
    detail: fs.existsSync(wrapperPath)
      ? wrapperPath
      : 'Not installed yet (run `dev-squad install` or `npm run install:global`)',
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
