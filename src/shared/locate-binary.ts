import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
