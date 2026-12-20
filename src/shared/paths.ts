import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ResolvedActiveSession {
  sessionId: string;
  sessionDir: string;
  socketPath: string;
}

export function getStateRoot(): string {
  if (process.env.DEV_SQUAD_STATE_DIR) {
    return process.env.DEV_SQUAD_STATE_DIR;
  }
  const preferred = path.join(os.homedir(), '.local', 'state', 'dev-squad');
  try {
    fs.mkdirSync(preferred, { recursive: true, mode: 0o700 });
    fs.accessSync(preferred, fs.constants.W_OK);
    return preferred;
  } catch {
    const fallback = path.join(
      os.tmpdir(),
      `dev-squad-state-${process.getuid?.() ?? 0}`,
    );
    fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
    return fallback;
  }
}

export function getSessionsDir(): string {
  return path.join(getStateRoot(), 'sessions');
}

export function getSessionDir(sessionId: string): string {
  return path.join(getSessionsDir(), sessionId);
}

export function getRuntimeDir(): string {
  const dir =
    process.env.DEV_SQUAD_RUNTIME_DIR ||
    (process.env.XDG_RUNTIME_DIR
      ? path.join(process.env.XDG_RUNTIME_DIR, 'dev-squad')
      : path.join(os.tmpdir(), `dev-squad-${process.getuid?.() ?? 0}`));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function getBrokerSocketPath(sessionId: string): string {
  return path.join(getRuntimeDir(), `${sessionId}.sock`);
}

function safeRealpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function isSocketFileLive(socketPath: string): boolean {
  try {
    const stat = fs.lstatSync(socketPath);
    return stat.isSocket();
  } catch {
    return false;
  }
}

export function resolveActiveSession(opts?: {
  sessionId?: string;
  socketPath?: string;
  workspaceRoot?: string;
}): ResolvedActiveSession | null {
  const explicitSessionId = opts?.sessionId || process.env.DEV_SQUAD_SESSION_ID;
  const explicitSocketPath = opts?.socketPath || process.env.DEV_SQUAD_SOCKET;

  if (explicitSessionId && explicitSocketPath) {
    if (isSocketFileLive(explicitSocketPath)) {
      return {
        sessionId: explicitSessionId,
        sessionDir: getSessionDir(explicitSessionId),
        socketPath: explicitSocketPath,
      };
    }
  }

  if (explicitSessionId) {
    const derivedSocket = getBrokerSocketPath(explicitSessionId);
    if (isSocketFileLive(derivedSocket)) {
      return {
        sessionId: explicitSessionId,
        sessionDir: getSessionDir(explicitSessionId),
        socketPath: derivedSocket,
      };
    }
  }

  if (explicitSocketPath && isSocketFileLive(explicitSocketPath)) {
    const inferredId = path.basename(explicitSocketPath, '.sock');
    return {
      sessionId: inferredId,
      sessionDir: getSessionDir(inferredId),
      socketPath: explicitSocketPath,
    };
  }

  const sessionsDir = getSessionsDir();
  if (!fs.existsSync(sessionsDir)) {
    return null;
  }

  const targetWorkspace = safeRealpath(opts?.workspaceRoot || process.cwd());
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates: Array<{
    sessionId: string;
    sessionDir: string;
    socketPath: string;
    createdAtMs: number;
  }> = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sessionId = entry.name;
    const sessionDir = path.join(sessionsDir, sessionId);
    const sessionFile = path.join(sessionDir, 'session.json');
    if (!fs.existsSync(sessionFile)) continue;

    try {
      const raw = JSON.parse(fs.readFileSync(sessionFile, 'utf8')) as {
        sessionId?: string;
        workspaceRoot?: string;
        createdAt?: string;
      };
      if (!raw.workspaceRoot) continue;
      if (safeRealpath(raw.workspaceRoot) !== targetWorkspace) continue;

      const resolvedId = raw.sessionId || sessionId;
      const socketPath = getBrokerSocketPath(resolvedId);
      if (!isSocketFileLive(socketPath)) continue;

      const createdAtMs = raw.createdAt ? Date.parse(raw.createdAt) || 0 : 0;
      candidates.push({
        sessionId: resolvedId,
        sessionDir,
        socketPath,
        createdAtMs,
      });
    } catch {
      continue;
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => b.createdAtMs - a.createdAtMs);
  const best = candidates[0]!;
  return {
    sessionId: best.sessionId,
    sessionDir: best.sessionDir,
    socketPath: best.socketPath,
  };
}
