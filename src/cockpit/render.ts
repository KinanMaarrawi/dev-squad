import path from 'node:path';
import type {
  AgentId,
  DispatchTarget,
  PeerMessage,
  SessionSnapshot,
} from '../shared/protocol.js';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  amber: '\x1b[38;5;215m',
  cyan: '\x1b[38;5;80m',
  green: '\x1b[38;5;78m',
  yellow: '\x1b[38;5;221m',
  red: '\x1b[38;5;203m',
  white: '\x1b[38;5;255m',
  gray: '\x1b[38;5;245m',
  muted: '\x1b[38;5;240m',
  bgBar: '\x1b[48;5;234m',
  bgPrompt: '\x1b[48;5;233m',
};

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_REGEX, '');
}

export function visibleLength(input: string): number {
  return stripAnsi(input).length;
}

export function truncateVisible(input: string, maxCols: number): string {
  if (maxCols <= 0) return '';
  if (visibleLength(input) <= maxCols) return input;
  if (maxCols <= 1) return stripAnsi(input).slice(0, maxCols);

  let visible = 0;
  let out = '';
  let i = 0;
  const limit = maxCols - 1;

  while (i < input.length && visible < limit) {
    if (input[i] === '\x1b') {
      const end = input.indexOf('m', i);
      if (end !== -1) {
        out += input.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    out += input[i];
    visible++;
    i++;
  }
  return `${out}…${ANSI.reset}`;
}

export function padVisible(input: string, width: number): string {
  const truncated = truncateVisible(input, width);
  const diff = width - visibleLength(truncated);
  return diff > 0 ? `${truncated}${' '.repeat(diff)}` : truncated;
}

export interface CockpitRenderState {
  snapshot: SessionSnapshot;
  target: DispatchTarget;
  inputBuffer: string;
  cursorIndex: number;
  scrollOffset: number;
  statusFlash?: string;
  cols: number;
  rows: number;
}

export interface RenderedFrame {
  ansi: string;
  cursorRow: number;
  cursorCol: number;
}

function renderStatusBadge(status: string): string {
  switch (status) {
    case 'busy':
      return `${ANSI.yellow}◉ BUSY${ANSI.reset}`;
    case 'idle':
      return `${ANSI.green}● IDLE${ANSI.reset}`;
    case 'starting':
      return `${ANSI.cyan}◌ INIT${ANSI.reset}`;
    default:
      return `${ANSI.muted}○ OFFLINE${ANSI.reset}`;
  }
}

function renderHopGauge(hopCount: number, maxHops: number): string {
  const slots = Math.max(1, Math.min(8, maxHops));
  let dots = '';
  for (let i = 0; i < slots; i++) {
    if (i < hopCount) {
      dots += hopCount >= maxHops ? `${ANSI.red}●` : `${ANSI.cyan}●`;
    } else {
      dots += `${ANSI.muted}○`;
    }
  }
  return `${dots}${ANSI.reset} ${hopCount}/${maxHops}`;
}

function formatMessageLines(msg: PeerMessage, maxWidth: number): string[] {
  const time = new Date(msg.ts).toTimeString().slice(0, 8);
  const fromColor =
    msg.from === 'claude'
      ? ANSI.amber
      : msg.from === 'gemini'
        ? ANSI.cyan
        : msg.from === 'system'
          ? ANSI.yellow
          : ANSI.white;

  const route =
    msg.from === 'system'
      ? `${fromColor}★ SYSTEM${ANSI.reset}`
      : `${fromColor}${ANSI.bold}${msg.from.toUpperCase()}${ANSI.reset}${ANSI.muted}→${ANSI.gray}${msg.to.toUpperCase()}${ANSI.reset}`;

  const kindTag =
    msg.kind === 'user_prompt' || msg.kind === 'system_notice'
      ? ''
      : ` ${ANSI.dim}[${msg.kind}]${ANSI.reset}`;

  const head = `${ANSI.muted}${time}${ANSI.reset} ${route}${kindTag} ${ANSI.white}${msg.summary}${ANSI.reset}`;
  const out = [truncateVisible(head, maxWidth)];

  if (
    msg.filesChanged &&
    msg.filesChanged.length > 0 &&
    maxWidth > 24
  ) {
    out.push(
      truncateVisible(
        `         ${ANSI.muted}↳ files: ${msg.filesChanged.join(', ')}${ANSI.reset}`,
        maxWidth,
      ),
    );
  }
  return out;
}

function buildRightColumnLines(
  snapshot: SessionSnapshot,
  colWidth: number,
  maxRows: number,
): string[] {
  const lines: string[] = [];
  const radar = snapshot.radar;

  lines.push(
    padVisible(
      `${ANSI.bold}${ANSI.cyan}GIT COLLISION RADAR${ANSI.reset}`,
      colWidth,
    ),
  );

  if (radar && radar.claimConflicts.length > 0) {
    for (const conflict of radar.claimConflicts.slice(0, 2)) {
      lines.push(
        padVisible(
          `${ANSI.red}⚠ OVERLAP:${ANSI.reset} ${conflict}`,
          colWidth,
        ),
      );
    }
  }

  const claudeClaims = snapshot.agents.claude.claimedFiles;
  const geminiClaims = snapshot.agents.gemini.claimedFiles;
  const cLabel = snapshot.agents.claude.profile?.displayName ?? 'Claude';
  const gLabel = snapshot.agents.gemini.profile?.displayName ?? 'Gemini';

  lines.push(
    padVisible(
      `${ANSI.amber}▪ ${cLabel}:${ANSI.reset} ${
        claudeClaims.length > 0 ? claudeClaims.join(', ') : `${ANSI.muted}(no claims)${ANSI.reset}`
      }`,
      colWidth,
    ),
  );
  lines.push(
    padVisible(
      `${ANSI.cyan}▪ ${gLabel}:${ANSI.reset} ${
        geminiClaims.length > 0 ? geminiClaims.join(', ') : `${ANSI.muted}(no claims)${ANSI.reset}`
      }`,
      colWidth,
    ),
  );

  if (radar && radar.dirtyFiles.length > 0) {
    for (const f of radar.dirtyFiles.slice(0, 3)) {
      const badge =
        f.state === 'conflict'
          ? `${ANSI.red}!CONFLICT${ANSI.reset}`
          : f.state === 'claimed'
            ? `${ANSI.green}${f.claimedBy[0]}${ANSI.reset}`
            : `${ANSI.yellow}unclaimed${ANSI.reset}`;
      lines.push(
        padVisible(
          `  ${ANSI.gray}${f.gitCode.trim() || 'M'}${ANSI.reset} ${f.path} ${ANSI.muted}(${badge}${ANSI.muted})${ANSI.reset}`,
          colWidth,
        ),
      );
    }
  } else {
    lines.push(
      padVisible(`${ANSI.muted}  working tree clean${ANSI.reset}`, colWidth),
    );
  }

  lines.push(padVisible(`${ANSI.muted}${'─'.repeat(Math.max(4, colWidth - 1))}${ANSI.reset}`, colWidth));
  lines.push(
    padVisible(
      `${ANSI.bold}${ANSI.amber}SQUAD BLACKBOARD (${snapshot.board.length})${ANSI.reset}`,
      colWidth,
    ),
  );

  if (snapshot.board.length === 0) {
    lines.push(
      padVisible(
        `${ANSI.muted}  /split, /duel, /baton or MCP squad_board${ANSI.reset}`,
        colWidth,
      ),
    );
  } else {
    for (const item of snapshot.board.slice(-5).reverse()) {
      const icon =
        item.kind === 'baton'
          ? `${ANSI.yellow}⚑`
          : item.kind === 'contract'
            ? `${ANSI.cyan}◈`
            : item.kind === 'finding'
              ? `${ANSI.red}◉`
              : `${ANSI.green}▫`;
      lines.push(
        padVisible(
          `${icon}${ANSI.reset} ${ANSI.white}[${item.kind}]${ANSI.reset} ${item.title}`,
          colWidth,
        ),
      );
    }
  }

  while (lines.length < maxRows) {
    lines.push(' '.repeat(colWidth));
  }
  return lines.slice(0, maxRows);
}

export function renderCockpitFrame(state: CockpitRenderState): RenderedFrame {
  const cols = Math.max(48, state.cols || 100);
  const rows = Math.max(7, state.rows || 14);
  const { snapshot } = state;

  const repoName = path.basename(snapshot.workspaceRoot) || 'workspace';
  const branch = snapshot.radar?.isGitRepo ? snapshot.radar.branch : 'no-git';
  const relay = snapshot.relay;

  const relayTag = !relay.enabled
    ? `${ANSI.red}PAUSED${ANSI.reset}`
    : relay.pausedReason === 'hop_limit_reached'
      ? `${ANSI.yellow}CAP ${relay.hopCount}/${relay.maxHops}${ANSI.reset}`
      : relay.conserveClaude
        ? `${ANSI.yellow}QUOTA-SHIELD${ANSI.reset}`
        : `${ANSI.green}AUTO${ANSI.reset}`;

  const webTag = snapshot.webUrl
    ? ` ${ANSI.muted}│${ANSI.reset} ${ANSI.cyan}${snapshot.webUrl.replace('http://', '')}${ANSI.reset}`
    : '';

  // Row 1: Top Header
  const headerContent =
    ` ${ANSI.bold}${ANSI.cyan}◆ DEV-SQUAD${ANSI.reset} ` +
    `${ANSI.white}${repoName}${ANSI.muted}:${branch}${ANSI.reset} ` +
    `${ANSI.muted}│${ANSI.reset} ${ANSI.gray}${snapshot.lineup.toUpperCase()}${ANSI.reset} ` +
    `${ANSI.muted}│${ANSI.reset} HOPS ${renderHopGauge(relay.hopCount, relay.maxHops)} [${relayTag}]` +
    webTag;
  const row1 = `${ANSI.bgBar}${padVisible(headerContent, cols)}${ANSI.reset}`;

  // Row 2: Dual Agent Status + Radar Pulse
  const cState = snapshot.agents.claude;
  const gState = snapshot.agents.gemini;
  const cName = cState.profile?.displayName ?? 'Claude';
  const gName = gState.profile?.displayName ?? 'Gemini';

  const conflictCount = snapshot.radar?.claimConflicts.length ?? 0;
  const unclaimedCount = snapshot.radar?.undeclaredEdits.length ?? 0;
  const radarBadge =
    conflictCount > 0
      ? `${ANSI.red}${ANSI.bold}⚠ ${conflictCount} COLLISION${ANSI.reset}`
      : unclaimedCount > 0
        ? `${ANSI.yellow}△ ${unclaimedCount} UNCLAIMED DIRTY${ANSI.reset}`
        : `${ANSI.green}✓ RADAR CLEAN${ANSI.reset}`;

  const statusLine =
    ` ${ANSI.amber}${ANSI.bold}${cName}${ANSI.reset} ${renderStatusBadge(cState.status)} ` +
    `${ANSI.muted}(${cState.claimedFiles.length} claims)${ANSI.reset}  ` +
    `${ANSI.muted}│${ANSI.reset}  ` +
    `${ANSI.cyan}${ANSI.bold}${gName}${ANSI.reset} ${renderStatusBadge(gState.status)} ` +
    `${ANSI.muted}(${gState.claimedFiles.length} claims)${ANSI.reset}  ` +
    `${ANSI.muted}│${ANSI.reset}  ${radarBadge}`;
  const row2 = padVisible(statusLine, cols);

  // Row 3: Separator
  const row3 = `${ANSI.muted}${'─'.repeat(cols)}${ANSI.reset}`;

  // Body rows (rows - 5: row1, row2, row3, hintBar, inputRow)
  const bodyHeight = Math.max(2, rows - 5);
  const twoColumn = cols >= 96 && bodyHeight >= 4;
  const rightWidth = twoColumn ? Math.min(44, Math.floor(cols * 0.35)) : 0;
  const leftWidth = twoColumn ? cols - rightWidth - 3 : cols - 1;

  const allFeedLines: string[] = [];
  if (snapshot.recentMessages.length === 0) {
    allFeedLines.push(
      `${ANSI.muted}  Squad channel ready. Type a prompt or run /split, /duel, /review, /baton, /conserve, /web.${ANSI.reset}`,
    );
  } else {
    for (const msg of snapshot.recentMessages) {
      allFeedLines.push(...formatMessageLines(msg, leftWidth));
    }
  }

  const maxOffset = Math.max(0, allFeedLines.length - bodyHeight);
  const clampedOffset = Math.min(Math.max(0, state.scrollOffset), maxOffset);
  const endIdx = allFeedLines.length - clampedOffset;
  const startIdx = Math.max(0, endIdx - bodyHeight);
  const visibleFeed = allFeedLines.slice(startIdx, endIdx);
  while (visibleFeed.length < bodyHeight) {
    visibleFeed.push('');
  }

  const rightLines = twoColumn
    ? buildRightColumnLines(snapshot, rightWidth, bodyHeight)
    : [];

  const bodyRows: string[] = [];
  for (let i = 0; i < bodyHeight; i++) {
    const leftCell = padVisible(` ${visibleFeed[i] ?? ''}`, leftWidth);
    if (twoColumn) {
      const rightCell = rightLines[i] ?? ' '.repeat(rightWidth);
      bodyRows.push(`${leftCell} ${ANSI.muted}│${ANSI.reset} ${rightCell}`);
    } else {
      bodyRows.push(padVisible(leftCell, cols));
    }
  }

  // Row N-1: Hint / Flash Bar
  const defaultHints =
    ' Tab:target │ /split  /duel  /review  /baton  /conserve  /pause  /resume  /hops  /web  /focus  /quit';
  const flashLine = state.statusFlash
    ? ` ${ANSI.cyan}▸ ${state.statusFlash}${ANSI.reset}`
    : `${ANSI.muted}${defaultHints}${ANSI.reset}`;
  const hintRow = `${ANSI.bgBar}${padVisible(flashLine, cols)}${ANSI.reset}`;

  // Row N: Interactive Prompt Bar
  const targetLabel =
    state.target === 'both'
      ? `${ANSI.white}${ANSI.bold}[@BOTH ▸]${ANSI.reset}`
      : state.target === 'claude'
        ? `${ANSI.amber}${ANSI.bold}[@${cName.toUpperCase()} ▸]${ANSI.reset}`
        : `${ANSI.cyan}${ANSI.bold}[@${gName.toUpperCase()} ▸]${ANSI.reset}`;

  const prefix = ` ${targetLabel} `;
  const prefixCols = visibleLength(prefix);
  const availInputCols = Math.max(8, cols - prefixCols - 1);

  let windowStart = 0;
  if (state.cursorIndex >= availInputCols) {
    windowStart = state.cursorIndex - availInputCols + 1;
  }
  const slicedInput = state.inputBuffer.slice(
    windowStart,
    windowStart + availInputCols,
  );
  const inputRow = `${ANSI.bgPrompt}${padVisible(`${prefix}${ANSI.white}${slicedInput}${ANSI.reset}`, cols)}${ANSI.reset}`;

  const allRows = [row1, row2, row3, ...bodyRows, hintRow, inputRow];
  const cursorRow = allRows.length;
  const cursorCol = Math.min(cols, prefixCols + (state.cursorIndex - windowStart) + 1);

  const ansi =
    '\x1b[H' +
    allRows.map((line) => `\x1b[2K${line}`).join('\r\n') +
    `\x1b[${cursorRow};${cursorCol}H`;

  return { ansi, cursorRow, cursorCol };
}
