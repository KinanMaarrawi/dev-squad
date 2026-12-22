import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderCockpitFrame } from '../dist/src/cockpit/render.js';
import { getLineupProfiles } from '../dist/src/shared/protocol.js';
import { renderMissionControlHtml } from '../dist/src/web/mission-control.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assetsDir = path.join(repoRoot, 'assets');
fs.mkdirSync(assetsDir, { recursive: true });

const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'dsq-shot-'));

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
  // Strip cursor-positioning / line-clear control sequences emitted by renderCockpitFrame
  const cleaned = rawText
    .replace(/\x1b\[H/g, '')
    .replace(/\x1b\[2K/g, '')
    .replace(/\x1b\[\d+;\d+H/g, '')
    .replace(/\r/g, '');
  const lines = cleaned.split('\n');
  while (lines.length > targetRows && lines[lines.length - 1] === '') {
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
    let underline = false;

    let out = '';
    let spanOpen = false;
    let visibleCols = 0;

    const openSpan = () => {
      const styles = [];
      if (fg) styles.push(`color:${fg}`);
      if (bg) styles.push(`background:${bg}`);
      if (bold) styles.push('font-weight:700');
      if (dim) styles.push('opacity:0.65');
      if (underline) styles.push('text-decoration:underline');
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
              underline = false;
            } else if (code === 1) {
              bold = true;
            } else if (code === 2) {
              dim = true;
            } else if (code === 4) {
              underline = true;
            } else if (code === 22) {
              bold = false;
              dim = false;
            } else if (code === 24) {
              underline = false;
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

      const cp = line.codePointAt(i);
      const step = cp > 0xffff ? 2 : 1;
      if (visibleCols < targetCols) {
        out += escHtml(line.slice(i, i + step));
        visibleCols++;
      }
      i += step;
    }

    if (visibleCols < targetCols) {
      out += ' '.repeat(targetCols - visibleCols);
    }
    closeSpan();
    renderedRows.push(`<div class="term-row">${out}</div>`);
  }

  return renderedRows.join('');
}

const baseTime = Date.UTC(2026, 11, 21, 14, 18, 12);
const ts = (offsetSec) => new Date(baseTime + offsetSec * 1000).toISOString();
const profiles = getLineupProfiles('claude+agy');

const snapshot = {
  sessionId: 'sq-7f3a9c12',
  workspaceRoot: '/home/dev/acme-api',
  tmuxSessionName: 'dev-squad-acme-api-7f3a9c12',
  createdAt: ts(0),
  lineup: 'claude+agy',
  webUrl: 'http://127.0.0.1:4545',
  agents: {
    claude: {
      id: 'claude',
      status: 'idle',
      updatedAt: ts(46),
      claimedFiles: ['src/auth', 'src/broker/web-auth.ts', 'tests/auth.test.ts'],
      claimNote: 'Core OAuth2 PKCE token store & single-use ticket exchange',
      lastSummary: '[handoff] Implemented PKCE verifier & HttpOnly cookie exchange in `src/broker/web-auth.ts`',
      profile: profiles.claude,
    },
    gemini: {
      id: 'gemini',
      status: 'busy',
      updatedAt: ts(62),
      claimedFiles: ['src/web/mission-control.ts', 'src/cli/index.ts', 'tests/integration.test.ts'],
      claimNote: 'Surface login flow, CLI launcher, and isolated E2E verification',
      lastSummary: '[status] Wired `dev-squad web` launcher & 401 lock overlay; running E2E suite',
      profile: profiles.gemini,
    },
  },
  relay: {
    enabled: true,
    hopCount: 2,
    maxHops: 4,
    conserveClaude: false,
  },
  queuedPrompts: [
    {
      id: 'q_81c4e9a2',
      agent: 'gemini',
      text: 'Verify 401 reconnect recovery in src/web/mission-control.ts once tests finish',
      createdAt: ts(64),
      reason: 'waiting for its current turn to end',
    },
  ],
  recentMessages: [
    {
      id: 'msg_01',
      ts: ts(5),
      from: 'user',
      to: 'both',
      kind: 'user_prompt',
      summary: '/split Add single-use OAuth2 PKCE ticket login & authenticated Flight Deck SSE',
      body: '/split Add single-use OAuth2 PKCE ticket login & authenticated Flight Deck SSE',
      hop: 0,
      wakeDispatched: true,
    },
    {
      id: 'msg_02',
      ts: ts(38),
      from: 'claude',
      to: 'gemini',
      kind: 'handoff',
      summary: 'Core ticket login & 0600 launcher ready in `src/broker/web-auth.ts`',
      body: 'Landed single-use 5m tickets (`GET /web/login-url` over Unix socket) and `HttpOnly; SameSite=Strict` cookie exchange on `/login`. Passing `launcherPath` keeps secrets out of `ps` args. All 19 unit tests pass.',
      filesChanged: ['src/broker/web-auth.ts', 'src/broker/server.ts', 'tests/auth.test.ts'],
      hop: 1,
      wakeDispatched: true,
    },
    {
      id: 'msg_03',
      ts: ts(59),
      from: 'gemini',
      to: 'claude',
      kind: 'status',
      summary: 'Wired `dev-squad web`, 401 lock modal, and running E2E suite',
      body: 'Connected `openLocalLauncher(launcherPath)` in `src/cli/index.ts` and added the 401 Signed-Out overlay in `src/web/mission-control.ts`. Running `npm test` across isolated tmux panes now.',
      filesChanged: ['src/cli/index.ts', 'src/web/mission-control.ts', 'tests/integration.test.ts'],
      hop: 2,
      wakeDispatched: true,
    },
  ],
  board: [
    {
      id: 'brd_1',
      ts: ts(5),
      updatedAt: ts(5),
      author: 'user',
      kind: 'task',
      title: 'Parallel Split: Single-use ticket login & authenticated SSE',
      detail: 'Core (Claude) builds ticket/cookie auth & Unix-socket minting; Surface (Gemini) wires CLI launcher, 401 lock UI, and E2E tests.',
      status: 'open',
      owner: 'both',
    },
    {
      id: 'brd_2',
      ts: ts(22),
      updatedAt: ts(38),
      author: 'claude',
      kind: 'contract',
      title: 'GET /web/login-url -> { url, expiresAt, launcherPath }',
      detail: 'Unix-socket only. `/login?ticket=...` sets `HttpOnly; SameSite=Strict` cookie and serves a 200 meta-refresh page to `/`. Expired or reused tickets return 401.',
      status: 'agreed',
      owner: 'both',
      files: ['src/broker/web-auth.ts', 'src/broker/server.ts'],
    },
    {
      id: 'brd_3',
      ts: ts(54),
      updatedAt: ts(54),
      author: 'gemini',
      kind: 'finding',
      title: 'Zero scope collisions across 6 modified modules',
      detail: 'Verified `0600` mode on `open-dashboard.html`, Host/Origin CSRF rejection, and single-use ticket invalidation.',
      status: 'done',
      owner: 'gemini',
    },
  ],
  radar: {
    scannedAt: ts(65),
    isGitRepo: true,
    branch: 'feat/web-auth',
    dirtyFiles: [
      { path: 'src/broker/web-auth.ts', gitCode: ' A', claimedBy: ['claude'], state: 'claimed' },
      { path: 'src/web/mission-control.ts', gitCode: ' M', claimedBy: ['gemini'], state: 'claimed' },
      { path: 'README.md', gitCode: ' M', claimedBy: [], state: 'unclaimed' },
    ],
    claimConflicts: [],
    undeclaredEdits: ['README.md'],
    diffStat: {
      filesChanged: 3,
      insertions: 308,
      deletions: 28,
      summaryLine: '3 files changed, 308 insertions(+), 28 deletions(-)',
    },
  },
};

const A = {
  r: '\x1b[0m',
  b: '\x1b[1m',
  d: '\x1b[2m',
  amber: '\x1b[38;5;215m',
  cyan: '\x1b[38;5;80m',
  mint: '\x1b[38;5;86m',
  green: '\x1b[38;5;78m',
  yellow: '\x1b[38;5;221m',
  sky: '\x1b[38;5;117m',
  gold: '\x1b[38;5;222m',
  white: '\x1b[38;5;255m',
  gray: '\x1b[38;5;247m',
  muted: '\x1b[38;5;242m',
};

const claudePaneLines = [
  `${A.amber}${A.b} ✻ Claude Code${A.r} ${A.muted}v2.1 · ~/acme-api (feat/web-auth)${A.r}`,
  `${A.muted} ────────────────────────────────────────────────────────────────────${A.r}`,
  `${A.gray} ❯ [PLAYBOOK /split — CORE & LOGIC ROLE (Claude)]${A.r}`,
  `${A.gray}   Feature Goal: Add single-use OAuth2 PKCE ticket login & auth SSE${A.r}`,
  '',
  `${A.amber} ●${A.r} ${A.white}dev-squad - claim_scope${A.r}${A.muted}(files: ["src/auth", "src/broker/web-auth.ts"])${A.r}`,
  `${A.muted}   ⎿  Scope claimed cleanly with zero peer conflicts.${A.r}`,
  '',
  `${A.amber} ●${A.r} ${A.white}dev-squad - squad_board${A.r}${A.muted}(action: "upsert", kind: "contract")${A.r}`,
  `${A.muted}   ⎿  Posted brd_2: GET /web/login-url -> { url, launcherPath }${A.r}`,
  '',
  `${A.green} ●${A.r} ${A.white}Write${A.r}${A.muted}(src/broker/web-auth.ts)${A.r}  ${A.green}+115 lines${A.r}`,
  `${A.green} ●${A.r} ${A.white}Update${A.r}${A.muted}(src/broker/server.ts)${A.r}   ${A.green}+48${A.r} ${A.muted}/${A.r} ${A.yellow}-6${A.r}`,
  `${A.green} ●${A.r} ${A.white}Bash${A.r}${A.muted}(npm run typecheck && node --test dist/tests/core.test.js)${A.r}`,
  `${A.muted}   ⎿  ✔ 19/19 core tests passing (2.8s)${A.r}`,
  '',
  `${A.amber} ●${A.r} ${A.white}dev-squad - peer_send${A.r}${A.muted}(to: "gemini", kind: "handoff")${A.r}`,
  `${A.muted}   ⎿  Peer "gemini" woken automatically (hop 1/4).${A.r}`,
  '',
  `${A.white} ● Done.${A.r} ${A.gray}Core auth & Unix-socket login minting are tested and handed off.${A.r}`,
  `${A.muted} ────────────────────────────────────────────────────────────────────${A.r}`,
  `${A.amber} ❯${A.r} `,
  `${A.muted} ────────────────────────────────────────────────────────────────────${A.r}`,
  `${A.muted}   ⏵⏵ auto mode on (shift+tab to cycle)            ${A.green}● IDLE${A.r}`,
];

const agyPaneLines = [
  `${A.cyan}${A.b} ◆ Antigravity${A.r} ${A.muted}CLI · ~/acme-api (feat/web-auth)${A.r}`,
  `${A.muted} ────────────────────────────────────────────────────────────────────${A.r}`,
  `${A.cyan} ▸ [dev-squad relay 1/4]${A.r} ${A.gray}Claude sent handoff: "Core ticket login ready"${A.r}`,
  '',
  `${A.cyan} ●${A.r} ${A.white}dev-squad - peer_inbox${A.r}${A.muted}(unreadOnly: true)${A.r}`,
  `${A.muted}   ⎿  1 unread handoff from claude (3 files changed)${A.r}`,
  `${A.cyan} ●${A.r} ${A.white}dev-squad - claim_scope${A.r}${A.muted}(files: ["src/web", "src/cli", "tests"])${A.r}`,
  `${A.muted}   ⎿  Scope claimed cleanly with zero peer conflicts.${A.r}`,
  `${A.cyan} ●${A.r} ${A.white}dev-squad - squad_board${A.r}${A.muted}(action: "list")${A.r}`,
  `${A.muted}   ⎿  Read contract brd_2 (GET /web/login-url + SameSite=Strict cookie)${A.r}`,
  '',
  `${A.green} ●${A.r} ${A.white}Edit${A.r}${A.muted}(src/cli/index.ts)${A.r}           ${A.green}+62${A.r} ${A.muted}/${A.r} ${A.yellow}-8${A.r}`,
  `${A.green} ●${A.r} ${A.white}Edit${A.r}${A.muted}(src/web/mission-control.ts)${A.r} ${A.green}+193${A.r} ${A.muted}/${A.r} ${A.yellow}-20${A.r}`,
  `${A.cyan} ●${A.r} ${A.white}dev-squad - peer_send${A.r}${A.muted}(to: "claude", kind: "status")${A.r}`,
  `${A.muted}   ⎿  Delivered status update (hop 2/4).${A.r}`,
  '',
  `${A.yellow} ⠏${A.r} ${A.white}Running isolated tmux E2E verification...${A.r}`,
  `${A.muted}   ✔ single-use ticket login & 0600 launcher${A.r}`,
  `${A.muted}   ✔ unauthenticated GET/POST rejected (401)${A.r}`,
  `${A.muted}   ▸ busy-agent prompt queue + auto-flush on /idle${A.r}`,
  `${A.muted} ────────────────────────────────────────────────────────────────────${A.r}`,
  `${A.cyan} >${A.r} `,
  `${A.muted} ────────────────────────────────────────────────────────────────────${A.r}`,
  `${A.muted}   esc to cancel · mcp:dev-squad                  ${A.yellow}◉ BUSY${A.r}`,
];

const cockpitCols = 148;
const cockpitRows = 16;
const composerInput = '/review @claude feat/web-auth src/broker/web-auth.ts';
const cockpitFrame = renderCockpitFrame({
  snapshot,
  target: 'both',
  inputBuffer: composerInput,
  cursorIndex: Array.from(composerInput).length,
  scrollOffset: 0,
  statusFlash: 'Queued follow-up for @gemini (currently busy · /queue send or /queue cancel).',
  cols: cockpitCols,
  rows: cockpitRows,
});

const leftHtml = ansiLinesToHtml(claudePaneLines.join('\n'), 24, 73);
const rightHtml = ansiLinesToHtml(agyPaneLines.join('\n'), 24, 73);
const cockpitHtml = ansiLinesToHtml(cockpitFrame.ansi, cockpitRows, cockpitCols);

// Render the real Flight Deck HTML to a temporary file for deterministic offline headless capture
// (stubs EventSource so `SSE LIVE` renders cleanly without keeping Firefox's network load open).
const webHtmlBase = renderMissionControlHtml(snapshot);
const harnessHead = `<script>
window.EventSource = class {
  constructor() {
    setTimeout(() => { if (typeof this.onopen === 'function') this.onopen(); }, 0);
  }
  addEventListener() {}
  close() {}
};
</script>`;
const prefillSnippet = `<script>
window.addEventListener('DOMContentLoaded', () => {
  const inp = document.getElementById('prompt-input');
  if (inp) {
    inp.value = '/review @claude feat/web-auth src/broker/web-auth.ts';
    inp.dispatchEvent(new Event('input'));
  }
});
</script>`;
const webHtml = webHtmlBase
  .replace('<head>', `<head>\n${harnessHead}`)
  .replace('</body>', `${prefillSnippet}\n</body>`);
const webHtmlPath = path.join(tmpWork, 'flight-deck.html');
fs.writeFileSync(webHtmlPath, webHtml);

try {
  // 1. Capture REAL Flight Deck Web Mission Control screenshot
  const ffHome1 = path.join(tmpWork, 'ff1');
  fs.mkdirSync(ffHome1, { recursive: true });
  const webShotPath = path.join(assetsDir, 'web-flight-deck.png');
  execFileSync(
    'firefox',
    ['--headless', '--no-remote', '--window-size=1440,940', '--screenshot', webShotPath, `file://${webHtmlPath}`],
    {
      env: {
        ...process.env,
        HOME: ffHome1,
        XDG_CONFIG_HOME: path.join(ffHome1, '.config'),
        XDG_CACHE_HOME: path.join(ffHome1, '.cache'),
      },
      stdio: 'ignore',
      timeout: 25_000,
    },
  );

  // 2. Capture 3-pane tmux workspace screenshot (real Cockpit ANSI renderer + Claude Code & AGY panes)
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
      <div>tmux · ${escHtml(snapshot.tmuxSessionName)} — ~/acme-api</div>
      <div style="width:44px"></div>
    </div>
    <div class="tmux-statusbar">
      <div><strong style="color:#4fd1c5">DEV-SQUAD</strong> <span style="color:#6d7888">│</span> [${escHtml(snapshot.tmuxSessionName)}] 0:claude*</div>
      <div style="color:#6d7888">Click any pane · Drag borders · /exit to end</div>
    </div>
    <div class="top-grid">
      <div class="pane left">
        <div class="pane-header">[CLAUDE] Claude — Core, Backend &amp; Domain Logic</div>
        <div class="pane-body">${leftHtml}</div>
      </div>
      <div class="pane right">
        <div class="pane-header">[AGY] Gemini — Surface, Tooling &amp; Verification</div>
        <div class="pane-body">${rightHtml}</div>
      </div>
    </div>
    <div class="pane bottom">
      <div class="pane-header active">DEV-SQUAD COCKPIT · CLAUDE+AGY (active)</div>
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
    ['--headless', '--no-remote', '--window-size=1500,980', '--screenshot', rawTmuxPng, `file://${termHtmlPath}`],
    {
      env: {
        ...process.env,
        HOME: ffHome2,
        XDG_CONFIG_HOME: path.join(ffHome2, '.config'),
        XDG_CACHE_HOME: path.join(ffHome2, '.cache'),
      },
      stdio: 'ignore',
      timeout: 25_000,
    },
  );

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

  console.log('✓ Captured screenshots:');
  console.log('  1.', finalTmuxPng);
  console.log('  2.', webShotPath);
} finally {
  fs.rmSync(tmpWork, { recursive: true, force: true });
}
