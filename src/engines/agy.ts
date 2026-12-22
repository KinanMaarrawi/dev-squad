import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installGlobalDevSquad } from '../cli/installer.js';
import { locateBinary } from '../shared/locate-binary.js';
import { shellQuote } from '../shared/shell.js';
import type { EngineAdapter } from './types.js';

/** Antigravity reads MCP and hook config from a global plugin, not from launch flags. */
function isPluginInstalled(): boolean {
  const pluginDir = path.join(
    os.homedir(),
    '.gemini',
    'config',
    'plugins',
    'dev-squad',
  );
  const agyPluginJson = path.join(pluginDir, 'plugin.json');
  const agyMcpJson = path.join(pluginDir, 'mcp_config.json');
  if (!fs.existsSync(agyPluginJson) || !fs.existsSync(agyMcpJson)) return false;
  try {
    const mcpRaw = JSON.parse(fs.readFileSync(agyMcpJson, 'utf8')) as {
      mcpServers?: { 'dev-squad'?: { command?: string; args?: string[] } };
    };
    const srv = mcpRaw.mcpServers?.['dev-squad'];
    return Boolean(
      srv?.command && fs.existsSync(srv.command) && srv.args?.[0] && fs.existsSync(srv.args[0]),
    );
  } catch {
    return false;
  }
}

export const agyEngine: EngineAdapter = {
  id: 'agy',
  label: 'Antigravity',
  binary: 'agy',
  buildCommand(ctx) {
    const loc = locateBinary('agy');
    if (!loc.path) {
      throw new Error(
        'Antigravity (`agy`) binary not found. Run `dev-squad demo` for simulated mode.',
      );
    }
    if (!isPluginInstalled()) {
      installGlobalDevSquad({ distRoot: ctx.distRoot, nodeBinary: ctx.nodeBin });
    }
    return `${shellQuote(loc.path)} --no-server`;
  },
};
