#!/usr/bin/env node
import { installGlobalDevSquad } from '../dist/src/cli/installer.js';

const res = installGlobalDevSquad();
console.log('✓ Installed dev-squad global CLI and Antigravity plugin:');
console.log(`  CLI wrapper : ${res.binWrapperPath} (pinned to ${res.nodeBinary})`);
console.log(`  AGY plugin  : ${res.pluginDir}`);
console.log(`  AGY config  : ${res.geminiConfigPath}`);
