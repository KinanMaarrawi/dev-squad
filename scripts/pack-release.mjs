#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
);

const version = pkg.version;
const tag = `v${version}`;
const distSrc = path.join(repoRoot, 'dist', 'src');

if (!fs.existsSync(path.join(distSrc, 'cli', 'index.js'))) {
  console.error('Error: dist/src/cli/index.js missing. Run `npm run build` first.');
  process.exit(1);
}

const releaseDir = path.join(repoRoot, 'release');
fs.rmSync(releaseDir, { recursive: true, force: true });
fs.mkdirSync(releaseDir, { recursive: true });

const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-squad-pack-'));
const bundleRoot = path.join(stageRoot, 'dev-squad');
fs.mkdirSync(bundleRoot, { recursive: true });

function copyCompiledJsOnly(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyCompiledJsOnly(srcPath, destPath);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

try {
  copyCompiledJsOnly(distSrc, path.join(bundleRoot, 'dist', 'src'));
  fs.mkdirSync(path.join(bundleRoot, 'scripts'), { recursive: true });
  fs.copyFileSync(
    path.join(repoRoot, 'scripts', 'install.mjs'),
    path.join(bundleRoot, 'scripts', 'install.mjs'),
  );
  if (fs.existsSync(path.join(repoRoot, 'scripts', 'install.sh'))) {
    fs.copyFileSync(
      path.join(repoRoot, 'scripts', 'install.sh'),
      path.join(bundleRoot, 'scripts', 'install.sh'),
    );
  }

  for (const file of ['package.json', 'README.md', 'LICENSE', 'AGENTS.md']) {
    const src = path.join(repoRoot, file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(bundleRoot, file));
    }
  }

  const versionedTar = path.join(releaseDir, `dev-squad-${tag}.tar.gz`);
  const latestTar = path.join(releaseDir, 'dev-squad.tar.gz');

  execFileSync('tar', ['-czf', versionedTar, '-C', stageRoot, 'dev-squad'], {
    stdio: 'inherit',
  });
  fs.copyFileSync(versionedTar, latestTar);

  for (const tarPath of [versionedTar, latestTar]) {
    const bytes = fs.readFileSync(tarPath);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    const baseName = path.basename(tarPath);
    fs.writeFileSync(`${tarPath}.sha256`, `${digest}  ${baseName}\n`);
    const sizeKb = (bytes.length / 1024).toFixed(1);
    console.log(`✓ Packed ${baseName} (${sizeKb} KB) · sha256=${digest.slice(0, 16)}…`);
  }
} finally {
  fs.rmSync(stageRoot, { recursive: true, force: true });
}
