import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

export function resolveDistRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // here is <repo>/dist/cli (or <repo>/src/cli)
  return path.resolve(here, '..');
}

export function resolvePinnedNodeBinary(): string {
  if (fs.existsSync('/usr/bin/node')) {
    return '/usr/bin/node';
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

  // 1. Write ~/.local/bin/dev-squad pinned to /usr/bin/node and ensure ~/.local/state/dev-squad/sessions exists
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
    `import(${JSON.stringify(`file://${cliEntry}`)})`,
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
      // Back up corrupted file rather than clobbering silently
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
