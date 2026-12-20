import { execFileSync } from 'node:child_process';
import {
  type AgentId,
  type AgentState,
  type DirtyFileRadarEntry,
  type GitRadarSnapshot,
  findClaimOverlaps,
  pathsOverlap,
} from './protocol.js';

function runGit(workspaceRoot: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd: workspaceRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    });
  } catch {
    return null;
  }
}

export function scanGitRadar(
  workspaceRoot: string,
  agents: Record<AgentId, AgentState>,
): GitRadarSnapshot {
  const scannedAt = new Date().toISOString();
  const claimConflicts = findClaimOverlaps(
    agents.claude.claimedFiles,
    agents.gemini.claimedFiles,
  );

  const statusOut = runGit(workspaceRoot, ['status', '--porcelain=v1', '-b', '-uall']);
  if (statusOut === null) {
    return {
      scannedAt,
      isGitRepo: false,
      branch: 'none',
      dirtyFiles: [],
      claimConflicts,
      undeclaredEdits: [],
      diffStat: {
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        summaryLine: 'not a git repository',
      },
    };
  }

  const lines = statusOut.split('\n').filter((line) => line.length > 0);
  let branch = 'HEAD';
  const dirtyFiles: DirtyFileRadarEntry[] = [];
  const undeclaredEdits: string[] = [];

  for (const line of lines) {
    if (line.startsWith('## ')) {
      const header = line.slice(3).trim();
      if (header.startsWith('No commits yet on ')) {
        branch = header.slice('No commits yet on '.length).trim();
      } else if (header.startsWith('Initial commit on ')) {
        branch = header.slice('Initial commit on '.length).trim();
      } else {
        branch = header.split('...')[0]?.split(' ')[0] || 'HEAD';
      }
      continue;
    }

    const gitCode = line.slice(0, 2);
    let rawPath = line.slice(3).trim();
    const arrowIdx = rawPath.indexOf(' -> ');
    if (arrowIdx !== -1) {
      rawPath = rawPath.slice(arrowIdx + 4).trim();
    }
    if (rawPath.startsWith('"') && rawPath.endsWith('"')) {
      rawPath = rawPath.slice(1, -1);
    }

    const claimedBy: AgentId[] = [];
    if (agents.claude.claimedFiles.some((p) => pathsOverlap(p, rawPath))) {
      claimedBy.push('claude');
    }
    if (agents.gemini.claimedFiles.some((p) => pathsOverlap(p, rawPath))) {
      claimedBy.push('gemini');
    }

    const state: DirtyFileRadarEntry['state'] =
      claimedBy.length > 1
        ? 'conflict'
        : claimedBy.length === 1
          ? 'claimed'
          : 'unclaimed';

    if (state === 'unclaimed') {
      undeclaredEdits.push(rawPath);
    }

    dirtyFiles.push({
      path: rawPath,
      gitCode,
      claimedBy,
      state,
    });
  }

  const shortStat = runGit(workspaceRoot, ['diff', '--shortstat'])?.trim() || '';
  let filesChanged = dirtyFiles.length;
  let insertions = 0;
  let deletions = 0;

  if (shortStat) {
    const filesMatch = shortStat.match(/(\d+)\s+files?\s+changed/);
    const insMatch = shortStat.match(/(\d+)\s+insertions?\(\+\)/);
    const delMatch = shortStat.match(/(\d+)\s+deletions?\(-\)/);
    if (filesMatch) filesChanged = Math.max(filesChanged, Number(filesMatch[1]));
    if (insMatch) insertions = Number(insMatch[1]);
    if (delMatch) deletions = Number(delMatch[1]);
  }

  const summaryLine =
    dirtyFiles.length === 0
      ? 'working tree clean'
      : shortStat || `${dirtyFiles.length} dirty file${dirtyFiles.length === 1 ? '' : 's'}`;

  return {
    scannedAt,
    isGitRepo: true,
    branch,
    dirtyFiles,
    claimConflicts,
    undeclaredEdits,
    diffStat: {
      filesChanged,
      insertions,
      deletions,
      summaryLine,
    },
  };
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
