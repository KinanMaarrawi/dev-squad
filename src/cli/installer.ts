import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface InstallOptions {
  homeDir?: string;
  distRoot?: string;
  nodeBinary?: string;
}

export interface InstallResult {
  binWrapperPath: string;
  pluginDir: string;
  geminiConfigPath: string;
  nodeBinary: string;
}

export interface UninstallOptions {
  homeDir?: string;
  purgeState?: boolean;
}

export interface UninstallResult {
  removedWrapper: boolean;
  removedPlugin: boolean;
  updatedGeminiConfig: boolean;
  purgedDirs: string[];
  skippedDirs?: string[];
}

export function resolveDistRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..');
}

function isNode22OrNewer(binaryPath: string): boolean {
  try {
    if (!fs.existsSync(binaryPath)) return false;
    const res = spawnSync(
      binaryPath,
      ['-p', 'process.versions.node.split(".")[0]'],
      {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    if (res.status !== 0) return false;
    const major = Number(res.stdout.trim());
    return Number.isFinite(major) && major >= 22;
  } catch {
    return false;
  }
}

export function resolvePinnedNodeBinary(): string {
  if (process.env.NODE_BINARY && isNode22OrNewer(process.env.NODE_BINARY)) {
    return process.env.NODE_BINARY;
  }
  // Prefer stable OS / Homebrew locations ONLY if they actually provide Node >= 22.
  // Otherwise fall back to process.execPath (e.g. nvm, fnm, mise, volta, Nix).
  const stableCandidates = [
    '/usr/bin/node',
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
  ];
  for (const candidate of stableCandidates) {
    if (isNode22OrNewer(candidate)) {
      return candidate;
    }
  }
  return process.execPath;
}

export function installGlobalDevSquad(
  options: InstallOptions = {},
): InstallResult {
  const homeDir = options.homeDir ?? os.homedir();
  const distRoot = options.distRoot ?? resolveDistRoot();
  const nodeBinary = options.nodeBinary ?? resolvePinnedNodeBinary();

  const cliEntry = path.join(distRoot, 'cli', 'index.js');
  const mcpEntry = path.join(distRoot, 'mcp', 'server.js');
  const hookEntry = path.join(distRoot, 'hooks', 'handler.js');

  // 1. Pre-create ~/.local/state/dev-squad/sessions and write ~/.local/bin/dev-squad
  const localStateSessions = path.join(
    homeDir,
    '.local',
    'state',
    'dev-squad',
    'sessions',
  );
  fs.mkdirSync(localStateSessions, { recursive: true, mode: 0o700 });

  const localBinDir = path.join(homeDir, '.local', 'bin');
  fs.mkdirSync(localBinDir, { recursive: true });
  const binWrapperPath = path.join(localBinDir, 'dev-squad');

  const wrapperScript = [
    `#!${nodeBinary}`,
    `import(${JSON.stringify(pathToFileURL(cliEntry).href)})`,
    `  .then((mod) => mod.runCli())`,
    `  .then((code) => { process.exitCode = code; })`,
    `  .catch((err) => {`,
    `    console.error('[dev-squad] fatal startup error:', err);`,
    `    process.exit(1);`,
    `  });`,
    '',
  ].join('\n');

  fs.writeFileSync(binWrapperPath, wrapperScript, { mode: 0o755 });
  fs.chmodSync(binWrapperPath, 0o755);

  // 2. Install Antigravity plugin in ~/.gemini/config/plugins/dev-squad/
  const geminiConfigRoot = path.join(homeDir, '.gemini', 'config');
  const pluginDir = path.join(geminiConfigRoot, 'plugins', 'dev-squad');
  fs.mkdirSync(pluginDir, { recursive: true });

  const pluginJson = {
    name: 'dev-squad',
    author: 'dev-squad',
  };
  fs.writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    `${JSON.stringify(pluginJson, null, 2)}\n`,
  );

  const mcpConfigJson = {
    mcpServers: {
      'dev-squad': {
        command: nodeBinary,
        args: [mcpEntry],
      },
    },
  };
  fs.writeFileSync(
    path.join(pluginDir, 'mcp_config.json'),
    `${JSON.stringify(mcpConfigJson, null, 2)}\n`,
  );

  const quotedNode = JSON.stringify(nodeBinary);
  const quotedHook = JSON.stringify(hookEntry);
  const hooksJson = {
    'dev-squad': {
      SessionStart: [
        {
          type: 'command',
          command: `${quotedNode} ${quotedHook} --platform agy --event SessionStart`,
          timeout: 5,
        },
      ],
      PreInvocation: [
        {
          type: 'command',
          command: `${quotedNode} ${quotedHook} --platform agy --event PreInvocation`,
          timeout: 5,
        },
      ],
      Stop: [
        {
          type: 'command',
          command: `${quotedNode} ${quotedHook} --platform agy --event Stop`,
          timeout: 5,
        },
      ],
    },
  };
  fs.writeFileSync(
    path.join(pluginDir, 'hooks.json'),
    `${JSON.stringify(hooksJson, null, 2)}\n`,
  );

  // 3. Non-destructively merge plugins["dev-squad"] = { enabled: true } in ~/.gemini/config/config.json
  const geminiConfigPath = path.join(geminiConfigRoot, 'config.json');
  let existingConfig: Record<string, unknown> = {};
  if (fs.existsSync(geminiConfigPath)) {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(geminiConfigPath, 'utf8'),
      ) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existingConfig = parsed as Record<string, unknown>;
      }
    } catch {
      fs.copyFileSync(
        geminiConfigPath,
        `${geminiConfigPath}.bak.${Date.now()}`,
      );
      existingConfig = {};
    }
  }

  const existingPlugins =
    existingConfig.plugins &&
    typeof existingConfig.plugins === 'object' &&
    !Array.isArray(existingConfig.plugins)
      ? (existingConfig.plugins as Record<string, unknown>)
      : {};

  existingConfig.plugins = {
    ...existingPlugins,
    'dev-squad': { enabled: true },
  };

  fs.writeFileSync(
    geminiConfigPath,
    `${JSON.stringify(existingConfig, null, 2)}\n`,
  );

  return {
    binWrapperPath,
    pluginDir,
    geminiConfigPath,
    nodeBinary,
  };
}

export function uninstallGlobalDevSquad(
  options: UninstallOptions = {},
): UninstallResult {
  const homeDir = options.homeDir ?? os.homedir();
  const binWrapperPath = path.join(homeDir, '.local', 'bin', 'dev-squad');
  const geminiConfigRoot = path.join(homeDir, '.gemini', 'config');
  const pluginDir = path.join(geminiConfigRoot, 'plugins', 'dev-squad');
  const geminiConfigPath = path.join(geminiConfigRoot, 'config.json');

  let removedWrapper = false;
  if (fs.existsSync(binWrapperPath)) {
    fs.unlinkSync(binWrapperPath);
    removedWrapper = true;
  }

  let removedPlugin = false;
  if (fs.existsSync(pluginDir)) {
    fs.rmSync(pluginDir, { recursive: true, force: true });
    removedPlugin = true;
  }

  let updatedGeminiConfig = false;
  if (fs.existsSync(geminiConfigPath)) {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(geminiConfigPath, 'utf8'),
      ) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === 'object' &&
        parsed.plugins &&
        typeof parsed.plugins === 'object' &&
        !Array.isArray(parsed.plugins) &&
        'dev-squad' in (parsed.plugins as Record<string, unknown>)
      ) {
        delete (parsed.plugins as Record<string, unknown>)['dev-squad'];
        fs.writeFileSync(
          geminiConfigPath,
          `${JSON.stringify(parsed, null, 2)}\n`,
        );
        updatedGeminiConfig = true;
      }
    } catch {
      // ignore unreadable config on uninstall
    }
  }

  const purgedDirs: string[] = [];
  const skippedDirs: string[] = [];
  if (options.purgeState) {
    const stateDir =
      !options.homeDir && process.env.DEV_SQUAD_STATE_DIR
        ? path.resolve(process.env.DEV_SQUAD_STATE_DIR)
        : path.join(homeDir, '.local', 'state', 'dev-squad');
    const installDir =
      !options.homeDir && process.env.DEV_SQUAD_INSTALL_DIR
        ? path.resolve(process.env.DEV_SQUAD_INSTALL_DIR)
        : path.join(homeDir, '.local', 'share', 'dev-squad');

    if (fs.existsSync(stateDir)) {
      if (fs.existsSync(path.join(stateDir, '.git'))) {
        skippedDirs.push(stateDir);
      } else {
        const sessionsSubdir = path.join(stateDir, 'sessions');
        let removedSessions = false;
        if (fs.existsSync(sessionsSubdir)) {
          if (fs.existsSync(path.join(sessionsSubdir, '.git'))) {
            skippedDirs.push(sessionsSubdir);
          } else {
            fs.rmSync(sessionsSubdir, { recursive: true, force: true });
            removedSessions = true;
          }
        }
        try {
          // Only remove parent stateDir if completely empty; never delete unrelated files
          fs.rmdirSync(stateDir);
          purgedDirs.push(stateDir);
        } catch {
          if (removedSessions) {
            purgedDirs.push(sessionsSubdir);
          }
          skippedDirs.push(stateDir);
        }
      }
    }

    if (fs.existsSync(installDir)) {
      if (
        fs.existsSync(path.join(installDir, '.git')) ||
        !isRecognizedDevSquadInstall(installDir)
      ) {
        skippedDirs.push(installDir);
      } else {
        fs.rmSync(installDir, { recursive: true, force: true });
        purgedDirs.push(installDir);
      }
    }
  }

  return {
    removedWrapper,
    removedPlugin,
    updatedGeminiConfig,
    purgedDirs,
    ...(skippedDirs.length > 0 ? { skippedDirs } : {}),
  };
}

function isRecognizedDevSquadInstall(dir: string): boolean {
  try {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        name?: unknown;
      };
      if (pkg.name === 'dev-squad') return true;
    }
    return fs.existsSync(path.join(dir, 'dist', 'src', 'cli', 'index.js'));
  } catch {
    return false;
  }
}
