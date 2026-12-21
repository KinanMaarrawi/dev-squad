import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';
import {
  type AgentId,
  type AgentState,
  type DirtyFileRadarEntry,
  type GitRadarSnapshot,
  findClaimOverlaps,
  pathsOverlap,
} from './protocol.js';

const SCAN_TIMEOUT_MS = 10_000;
const MAX_BUFFER = 32 * 1024 * 1024;
const PREFIX_ARGS = ['rev-parse', '--show-prefix'];
const STATUS_ARGS = ['status', '--porcelain=v1', '-z', '-b', '-uall'];
const SHORTSTAT_ARGS = ['diff', '--shortstat'];

/** Git working-tree facts, independent of who claimed what. */
export interface GitScan {
  scannedAt: string;
  isGitRepo: boolean;
  branch: string;
  files: Array<{ path: string; gitCode: string }>;
  shortStat: string;
  /** Set when git ran but could not finish (for example, a timeout). */
  error?: string;
}

function runGit(workspaceRoot: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd: workspaceRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: SCAN_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
    });
  } catch {
    return null;
  }
}

function runGitAsync(workspaceRoot: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd: workspaceRoot,
        encoding: 'utf8',
        timeout: SCAN_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
      },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

function parseBranch(header: string): string {
  for (const prefix of ['No commits yet on ', 'Initial commit on ']) {
    if (header.startsWith(prefix)) return header.slice(prefix.length).trim();
  }
  return header.split('...')[0]?.split(' ')[0] || 'HEAD';
}

function parseScan(prefixOut: string, statusOut: string, shortStat: string): GitScan {
  // Porcelain paths are relative to the repository root; claims are relative to the workspace.
  const prefix = prefixOut.replace(/\n$/, '');
  const files: GitScan['files'] = [];
  let branch = 'HEAD';

  const records = statusOut.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (!record) continue;
    if (record.startsWith('## ')) {
      branch = parseBranch(record.slice(3).trim());
      continue;
    }
    const gitCode = record.slice(0, 2);
    const repoPath = record.slice(3);
    files.push({
      path: prefix ? path.posix.relative(prefix, repoPath) : repoPath,
      gitCode,
    });
    // With -z, renames and copies are followed by the original path.
    if (/[RC]/.test(gitCode)) i++;
  }

  return {
    scannedAt: new Date().toISOString(),
    isGitRepo: true,
    branch,
    files,
    shortStat: shortStat.trim(),
  };
}

export function emptyGitScan(error?: string): GitScan {
  return {
    scannedAt: new Date().toISOString(),
    isGitRepo: false,
    branch: 'none',
    files: [],
    shortStat: '',
    ...(error ? { error } : {}),
  };
}

/** Scan without blocking the event loop, so hook requests are never held up by git. */
export async function scanGitAsync(workspaceRoot: string): Promise<GitScan> {
  let prefix: string;
  try {
    prefix = await runGitAsync(workspaceRoot, PREFIX_ARGS);
  } catch (err) {
    const killed = (err as { killed?: boolean }).killed === true;
    return emptyGitScan(killed ? 'git timed out' : undefined);
  }
  try {
    const [status, shortStat] = await Promise.all([
      runGitAsync(workspaceRoot, STATUS_ARGS),
      runGitAsync(workspaceRoot, SHORTSTAT_ARGS).catch(() => ''),
    ]);
    return parseScan(prefix, status, shortStat);
  } catch (err) {
    const killed = (err as { killed?: boolean }).killed === true;
    return emptyGitScan(killed ? 'git status timed out' : 'git status failed');
  }
}

export function buildRadarSnapshot(
  scan: GitScan,
  agents: Record<AgentId, AgentState>,
): GitRadarSnapshot {
  const claimConflicts = findClaimOverlaps(
    agents.claude.claimedFiles,
    agents.gemini.claimedFiles,
  );
  const undeclaredEdits: string[] = [];
  const dirtyFiles: DirtyFileRadarEntry[] = scan.files.map((file) => {
    const claimedBy = (['claude', 'gemini'] as const).filter((id) =>
      agents[id].claimedFiles.some((claim) => pathsOverlap(claim, file.path)),
    );
    const state: DirtyFileRadarEntry['state'] =
      claimedBy.length > 1
        ? 'conflict'
        : claimedBy.length === 1
          ? 'claimed'
          : 'unclaimed';
    if (state === 'unclaimed') undeclaredEdits.push(file.path);
    return { path: file.path, gitCode: file.gitCode, claimedBy, state };
  });

  const count = (pattern: RegExp): number =>
    Number(scan.shortStat.match(pattern)?.[1] ?? 0);

  let summaryLine: string;
  if (scan.error) summaryLine = scan.error;
  else if (!scan.isGitRepo) summaryLine = 'not a git repository';
  else if (dirtyFiles.length === 0) summaryLine = 'working tree clean';
  else {
    summaryLine =
      scan.shortStat ||
      `${dirtyFiles.length} dirty file${dirtyFiles.length === 1 ? '' : 's'}`;
  }

  return {
    scannedAt: scan.scannedAt,
    isGitRepo: scan.isGitRepo,
    branch: scan.branch,
    dirtyFiles,
    claimConflicts,
    undeclaredEdits,
    diffStat: {
      filesChanged: Math.max(
        dirtyFiles.length,
        count(/(\d+)\s+files?\s+changed/),
      ),
      insertions: count(/(\d+)\s+insertions?\(\+\)/),
      deletions: count(/(\d+)\s+deletions?\(-\)/),
      summaryLine,
    },
  };
}

export function scanGitRadar(
  workspaceRoot: string,
  agents: Record<AgentId, AgentState>,
): GitRadarSnapshot {
  const prefix = runGit(workspaceRoot, PREFIX_ARGS);
  const status = prefix === null ? null : runGit(workspaceRoot, STATUS_ARGS);
  const scan =
    prefix === null || status === null
      ? emptyGitScan()
      : parseScan(prefix, status, runGit(workspaceRoot, SHORTSTAT_ARGS) ?? '');
  return buildRadarSnapshot(scan, agents);
}

export function captureGitBatonSummary(workspaceRoot: string): string {
  const status = runGit(workspaceRoot, ['status', '--short'])?.trim() || '(clean working tree)';
  const diffStat = runGit(workspaceRoot, ['diff', '--stat'])?.trim() || '(no unstaged tracked diff)';
  return [
    '### Git Working Tree Status',
    '```text',
    status,
    '```',
    '### Git Diff Stat',
    '```text',
    diffStat,
    '```',
  ].join('\n');
}
