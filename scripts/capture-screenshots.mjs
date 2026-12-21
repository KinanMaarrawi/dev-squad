import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brokerRequest } from '../dist/src/broker/server.js';
import { launchSquadSession } from '../dist/src/cli/bootstrap.js';
import { TmuxController, buildTmuxEnv } from '../dist/src/tmux/controller.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assetsDir = path.join(repoRoot, 'assets');
fs.mkdirSync(assetsDir, { recursive: true });

const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'dsq-shot-'));
process.env.DEV_SQUAD_STATE_DIR = path.join(tmpWork, 'state');
process.env.DEV_SQUAD_RUNTIME_DIR = path.join(tmpWork, 'rt');
process.env.DEV_SQUAD_SIM_FAST = '1';

const tmuxSocketName = `shot-${Date.now().toString(36)}`;
const tmuxEnv = buildTmuxEnv(tmuxSocketName);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function xterm256ToHex(n) {
  const std = [
    '#0b0d10', '#e05260', '#3ecf8e', '#e5a952',
    '#5c9cf5', '#c084fc', '#4fd1c5', '#d8dee9',
    '#4a5464', '#f43f5e', '#4ade80', '#fbbf24',
    '#60a5fa', '#e879f9', '#5eead4', '#ffffff',
  ];
  if (n < 16) return std[n] || '#eef2f6';
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    const h = v.toString(16).padStart(2, '0');
    return `#${h}${h}${h}`;
  }
  const idx = n - 16;
  const r = Math.floor(idx / 36);
  const g = Math.floor((idx % 36) / 6);
  const b = idx % 6;
  const levels = [0, 95, 135, 175, 215, 255];
  const hex = (c) => levels[c].toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function escHtml(s) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function ansiLinesToHtml(rawText, targetRows, targetCols) {
  const lines = rawText.replace(/\r/g, '').split('\n');
  // tmux capture-pane -p adds a trailing empty element after final newline
  if (lines.length > targetRows && lines[lines.length - 1] === '') {
    lines.pop();
  }
  while (lines.length < targetRows) lines.push('');

  const renderedRows = [];

  for (let rowIdx = 0; rowIdx < targetRows; rowIdx++) {
    const line = lines[rowIdx] ?? '';
    let fg = null;
    let bg = null;
    let bold = false;
    let dim = false;

    let out = '';
    let spanOpen = false;
    let visibleCols = 0;

    const openSpan = () => {
      const styles = [];
      if (fg) styles.push(`color:${fg}`);
      if (bg) styles.push(`background:${bg}`);
      if (bold) styles.push('font-weight:700');
      if (dim) styles.push('opacity:0.65');
      if (styles.length > 0) {
        out += `<span style="${styles.join(';')}">`;
        spanOpen = true;
      }
    };

    const closeSpan = () => {
      if (spanOpen) {
        out += '</span>';
        spanOpen = false;
      }
    };

    let i = 0;
    while (i < line.length) {
      if (line[i] === '\x1b' && line[i + 1] === '[') {
        const mIdx = line.indexOf('m', i + 2);
        if (mIdx !== -1) {
          closeSpan();
          const paramsStr = line.slice(i + 2, mIdx);
          const parts = paramsStr === '' ? [0] : paramsStr.split(';').map(Number);
          for (let p = 0; p < parts.length; p++) {
            const code = parts[p];
            if (code === 0) {
              fg = null;
              bg = null;
              bold = false;
              dim = false;
            } else if (code === 1) {
              bold = true;
            } else if (code === 2) {
              dim = true;
            } else if (code === 22) {
              bold = false;
              dim = false;
            } else if (code === 39) {
              fg = null;
            } else if (code === 49) {
              bg = null;
            } else if (code >= 30 && code <= 37) {
              fg = xterm256ToHex(code - 30);
            } else if (code >= 90 && code <= 97) {
              fg = xterm256ToHex(code - 90 + 8);
            } else if (code >= 40 && code <= 47) {
              bg = xterm256ToHex(code - 40);
            } else if (code >= 100 && code <= 107) {
              bg = xterm256ToHex(code - 100 + 8);
            } else if (code === 38 && parts[p + 1] === 5) {
              fg = xterm256ToHex(parts[p + 2] ?? 7);
              p += 2;
            } else if (code === 48 && parts[p + 1] === 5) {
              bg = xterm256ToHex(parts[p + 2] ?? 0);
              p += 2;
            } else if (code === 38 && parts[p + 1] === 2) {
              fg = `rgb(${parts[p + 2]},${parts[p + 3]},${parts[p + 4]})`;
              p += 4;
            } else if (code === 48 && parts[p + 1] === 2) {
              bg = `rgb(${parts[p + 2]},${parts[p + 3]},${parts[p + 4]})`;
              p += 4;
            }
          }
          openSpan();
          i = mIdx + 1;
          continue;
        }
      }

      if (visibleCols < targetCols) {
        out += escHtml(line[i]);
        visibleCols++;
      }
      i++;
    }

    if (visibleCols < targetCols) {
      out += ' '.repeat(targetCols - visibleCols);
    }
    closeSpan();
    renderedRows.push(`<div class="term-row">${out}</div>`);
  }

  return renderedRows.join('');
}

const launched = await launchSquadSession({
  workspaceRoot: repoRoot,
  lineup: 'demo',
  maxHops: 4,
  conserveClaude: false,
  enableWeb: true,
  attach: false,
  tmuxSocketName,
});

const tmux = new TmuxController(launched.tmuxSessionName, tmuxSocketName);

try {
  // Resize window to crisp 148x40 for proportional screenshot
  execFileSync(
    'tmux',
    ['-L', tmuxSocketName, 'resize-window', '-t', launched.tmuxSessionName, '-x', '148', '-y', '39'],
    { env: tmuxEnv },
  );

  // Wait for both simulated agents to become idle
  for (let i = 0; i < 40; i++) {
    const snap = await brokerRequest(launched.socketPath, 'GET', '/snapshot');
    if (snap.agents.claude.status === 'idle' && snap.agents.gemini.status === 'idle') break;
    await sleep(100);
  }

  // Sign in via a single-use ticket from the Unix socket and capture session cookie
  const apiLogin = await brokerRequest(launched.socketPath, 'GET', '/web/login-url');
  const loginRes = await fetch(apiLogin.url);
  const rawSetCookie =
    (typeof loginRes.headers.getSetCookie === 'function' && loginRes.headers.getSetCookie()[0]) ||
    loginRes.headers.get('set-cookie') ||
    '';
  const sessionCookie = rawSetCookie.split(';')[0];

  // Trigger real /split playbook via the live authenticated Web API -> runs real tmux pane wakeups + MCP calls + relay!
  await fetch(`${launched.webUrl}/playbook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: sessionCookie,
    },
    body: JSON.stringify({
      playbook: 'split',
      arg: 'Add streaming OAuth2 PKCE session broker & E2E verification',
    }),
  });

  // Wait for bidirectional auto-relay round-trip to settle
  for (let i = 0; i < 50; i++) {
    await sleep(120);
    const snap = await brokerRequest(launched.socketPath, 'GET', '/snapshot');
    const hasHandoff = snap.recentMessages.some((m) => m.from === 'claude' && m.kind === 'handoff');
    const hasReply = snap.recentMessages.some((m) => m.from === 'gemini' && m.kind === 'status');
    if (hasHandoff && hasReply && snap.agents.claude.status === 'idle' && snap.agents.gemini.status === 'idle') {
      break;
    }
  }

  // Add one realistic architectural finding onto the Blackboard
  await brokerRequest(launched.socketPath, 'POST', '/board', {
    author: 'gemini',
    kind: 'finding',
    title: 'Zero scope collisions across 26 modules',
    detail: 'Verified Unix socket <108B invariant and fail-open 1500ms hook timeout.',
    status: 'agreed',
    owner: 'gemini',
  });

  // Type an in-progress command into the real Cockpit pane without pressing Enter so users see the live prompt!
  const panesRaw = execFileSync(
    'tmux',
    [
      '-L',
      tmuxSocketName,
      'list-panes',
      '-t',
      launched.tmuxSessionName,
      '-F',
      '#{pane_id}\t#{pane_width}\t#{pane_height}\t#{pane_active}\t#{pane_title}',
    ],
    { encoding: 'utf8', env: tmuxEnv },
  ).trim();

  const paneInfos = panesRaw.split('\n').map((line) => {
    const [id, w, h, active, title] = line.split('\t');
    return { id, width: Number(w), height: Number(h), active: active === '1', title };
  });

  const cockpitPane = paneInfos[2];
  execFileSync(
    'tmux',
    ['-L', tmuxSocketName, 'send-keys', '-t', cockpitPane.id, '-l', '/duel Event-driven Unix socket SSE vs polling'],
    { env: tmuxEnv },
  );
  await sleep(180);

  // 1. Capture REAL Flight Deck Web Mission Control screenshot using a fresh browser sign-in ticket
  const browserLogin = await brokerRequest(launched.socketPath, 'GET', '/web/login-url');
  const ffHome1 = path.join(tmpWork, 'ff1');
  fs.mkdirSync(ffHome1, { recursive: true });
  const webShotPath = path.join(assetsDir, 'web-flight-deck.png');
  execFileSync(
    'firefox',
    ['--headless', '--window-size=1440,900', '--screenshot', webShotPath, browserLogin.url],
    { env: { ...process.env, HOME: ffHome1 }, stdio: 'ignore' },
  );

  // 2. Capture REAL ANSI buffers from all 3 live tmux panes
  const capturePane = (pane) =>
    execFileSync(
      'tmux',
      ['-L', tmuxSocketName, 'capture-pane', '-e', '-N', '-p', '-t', pane.id],
      { encoding: 'utf8', env: tmuxEnv },
    );

  const leftAnsi = capturePane(paneInfos[0]);
  const rightAnsi = capturePane(paneInfos[1]);
  const cockpitAnsi = capturePane(paneInfos[2]);

  const leftHtml = ansiLinesToHtml(leftAnsi, paneInfos[0].height, paneInfos[0].width);
  const rightHtml = ansiLinesToHtml(rightAnsi, paneInfos[1].height, paneInfos[1].width);
  const cockpitHtml = ansiLinesToHtml(cockpitAnsi, paneInfos[2].height, paneInfos[2].width);

  const terminalHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: #06080b;
    padding: 18px;
    display: inline-block;
    font-family: "JetBrains Mono", "DejaVu Sans Mono", "Liberation Mono", monospace;
    -webkit-font-smoothing: antialiased;
  }
  .window {
    background: #0b0d10;
    border: 1px solid rgba(255,255,255,0.14);
    border-radius: 12px;
    overflow: hidden;
    box-shadow: 0 20px 48px rgba(0,0,0,0.65);
  }
  .titlebar {
    background: #12161e;
    border-bottom: 1px solid rgba(255,255,255,0.08);
    padding: 9px 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    color: #8b96a8;
    font-size: 12px;
  }
  .dots { display: flex; gap: 7px; }
  .dot { width: 11px; height: 11px; border-radius: 50%; }
  .dot.r { background: #ff5f56; }
  .dot.y { background: #ffbd2e; }
  .dot.g { background: #27c93f; }
  .tmux-statusbar {
    background: #11141a;
    color: #a5b0bf;
    font-size: 12px;
    padding: 3px 10px;
    display: flex;
    justify-content: space-between;
    border-bottom: 1px solid #1e2430;
  }
  .top-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    border-bottom: 1px solid #4fd1c5;
  }
  .pane {
    background: #0b0d10;
    color: #eef2f6;
    overflow: hidden;
  }
  .pane.left {
    border-right: 1px solid #2a313d;
  }
  .pane-header {
    font-size: 11.5px;
    font-weight: 700;
    padding: 2px 8px;
    background: #0f1319;
    color: #8e9bad;
    border-bottom: 1px solid #1f2632;
    white-space: nowrap;
    overflow: hidden;
  }
  .pane-header.active {
    color: #4fd1c5;
    border-bottom-color: rgba(79,209,197,0.35);
  }
  .pane-body {
    padding: 2px 4px;
    font-size: 12px;
    line-height: 1.32;
  }
  .term-row {
    white-space: pre;
    font-variant-ligatures: none;
  }
</style>
</head>
<body>
  <div class="window" id="win">
    <div class="titlebar">
      <div class="dots"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span></div>
      <div>tmux · ${escHtml(launched.tmuxSessionName)} — ~/Documents/dev-squad</div>
      <div style="width:44px"></div>
    </div>
    <div class="tmux-statusbar">
      <div><strong style="color:#4fd1c5">DEV-SQUAD</strong> <span style="color:#6d7888">│</span> [${escHtml(launched.tmuxSessionName)}] 0:node*</div>
      <div style="color:#6d7888">Click any pane · Drag borders · /quit to exit</div>
    </div>
    <div class="top-grid">
      <div class="pane left">
        <div class="pane-header">${escHtml(paneInfos[0].title)}</div>
        <div class="pane-body">${leftHtml}</div>
      </div>
      <div class="pane right">
        <div class="pane-header">${escHtml(paneInfos[1].title)}</div>
        <div class="pane-body">${rightHtml}</div>
      </div>
    </div>
    <div class="pane bottom">
      <div class="pane-header active">${escHtml(paneInfos[2].title)} (active)</div>
      <div class="pane-body">${cockpitHtml}</div>
    </div>
  </div>
</body>
</html>`;

  const termHtmlPath = path.join(tmpWork, 'tmux-capture.html');
  fs.writeFileSync(termHtmlPath, terminalHtml);

  const ffHome2 = path.join(tmpWork, 'ff2');
  fs.mkdirSync(ffHome2, { recursive: true });
  const rawTmuxPng = path.join(tmpWork, 'raw-tmux.png');
  const finalTmuxPng = path.join(assetsDir, 'tmux-workspace.png');

  execFileSync(
    'firefox',
    ['--headless', '--window-size=1500,980', '--screenshot', rawTmuxPng, `file://${termHtmlPath}`],
    { env: { ...process.env, HOME: ffHome2 }, stdio: 'ignore' },
  );

  // Trim excess outer canvas around the terminal window leaving a clean 18px dark margin
  execFileSync('magick', [
    rawTmuxPng,
    '-fuzz',
    '1%',
    '-trim',
    '+repage',
    '-bordercolor',
    '#06080b',
    '-border',
    '16x16',
    finalTmuxPng,
  ]);

  console.log('✓ Captured real screenshots:');
  console.log('  1.', finalTmuxPng);
  console.log('  2.', webShotPath);
} finally {
  tmux.killSession();
  tmux.killServerIfIsolated();
  fs.rmSync(tmpWork, { recursive: true, force: true });
}
