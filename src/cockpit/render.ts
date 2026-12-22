import path from 'node:path';
import {
  completeCommand,
  findCommand,
  tokenizeInput,
  type InputToken,
} from '../shared/commands.js';
import type {
  DispatchTarget,
  PeerMessage,
  SessionSnapshot,
} from '../shared/protocol.js';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  underline: '\x1b[4m',
  amber: '\x1b[38;5;215m',
  cyan: '\x1b[38;5;80m',
  mint: '\x1b[38;5;86m',
  sky: '\x1b[38;5;117m',
  gold: '\x1b[38;5;222m',
  violet: '\x1b[38;5;183m',
  green: '\x1b[38;5;78m',
  yellow: '\x1b[38;5;221m',
  red: '\x1b[38;5;203m',
  white: '\x1b[38;5;255m',
  silver: '\x1b[38;5;250m',
  gray: '\x1b[38;5;247m',
  muted: '\x1b[38;5;243m',
  bgBar: '\x1b[48;5;234m',
  bgPrompt: '\x1b[48;5;233m',
  bgToken: '\x1b[48;5;236m',
};

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1b\[[0-9;]*m/g;
// eslint-disable-next-line no-control-regex
const UNSAFE_ESCAPE_REGEX =
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export function sanitizeInlineText(input: string): string {
  return input
    .replace(UNSAFE_ESCAPE_REGEX, '')
    .replace(/[\r\n\t]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

export function sanitizeMultilineText(input: string): string {
  return input
    .replace(UNSAFE_ESCAPE_REGEX, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
}

export function codePointWidth(cp: number): number {
  if (
    cp < 0x20 ||
    (cp >= 0x7f && cp < 0xa0) ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    cp === 0x2060 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0xfeff ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return 0;
  }
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) ||
      (cp >= 0x3250 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0xa4c6) ||
      (cp >= 0xa960 && cp <= 0xa97c) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6b) ||
      (cp >= 0xff01 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f000 && cp <= 0x1fbff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

export function stripAnsi(input: string): string {
  return input.replace(ANSI_REGEX, '');
}

export function visibleLength(input: string): number {
  const plain = stripAnsi(input);
  let cols = 0;
  for (const ch of plain) {
    cols += codePointWidth(ch.codePointAt(0)!);
  }
  return cols;
}

export function truncateVisible(input: string, maxCols: number): string {
  if (maxCols <= 0) return '';
  if (visibleLength(input) <= maxCols) return input;
  if (maxCols <= 1) {
    const first = Array.from(stripAnsi(input))[0];
    return first && codePointWidth(first.codePointAt(0)!) <= maxCols ? first : '…';
  }

  let visible = 0;
  let out = '';
  let i = 0;
  const limit = maxCols - 1;

  while (i < input.length) {
    if (input[i] === '\x1b' && input[i + 1] === '[') {
      const end = input.indexOf('m', i);
      if (end !== -1) {
        out += input.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    const cp = input.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const w = codePointWidth(cp);
    if (visible + w > limit) {
      break;
    }
    out += input.slice(i, i + step);
    visible += w;
    i += step;
  }
  return `${out}…${ANSI.reset}`;
}

export function padVisible(input: string, width: number): string {
  const truncated = truncateVisible(input, width);
  const diff = width - visibleLength(truncated);
  return diff > 0 ? `${truncated}${' '.repeat(diff)}` : truncated;
}

function tokenStyle(
  tok: InputToken,
  opts: { inComposer?: boolean; baseTextColor?: string } = {},
): string {
  const pill = opts.inComposer ? ANSI.bgToken : '';
  const baseText = opts.baseTextColor ?? ANSI.white;
  switch (tok.kind) {
    case 'command':
      return `${pill}${ANSI.bold}${ANSI.mint}`;
    case 'unknown-command':
      return `${pill}${ANSI.bold}${ANSI.underline}${ANSI.red}`;
    case 'target': {
      const lower = tok.text.toLowerCase();
      if (lower === '@claude' || lower === '@alpha') {
        return `${pill}${ANSI.bold}${ANSI.amber}`;
      }
      if (lower === '@gemini' || lower === '@agy' || lower === '@omega') {
        return `${pill}${ANSI.bold}${ANSI.cyan}`;
      }
      return `${pill}${ANSI.bold}${ANSI.violet}`;
    }
    case 'arg':
      return ANSI.sky;
    case 'path':
      return ANSI.gold;
    case 'text':
    default:
      return baseText;
  }
}

export function formatTokensAnsi(
  raw: string,
  baseTextColor: string = ANSI.white,
): string {
  if (!raw) return '';
  const tokens = tokenizeInput(raw);
  let out = '';
  for (const tok of tokens) {
    out += `${tokenStyle(tok, { baseTextColor })}${tok.text}${ANSI.reset}`;
  }
  return out;
}

/**
 * Word-wraps plain sanitized text to `firstWidth` on line 0 and `nextWidth` on subsequent lines,
 * preserving every code point and returning parallel ANSI-highlighted lines via `tokenizeInput`.
 */
export function wrapHighlightedText(
  plainText: string,
  firstWidth: number,
  nextWidth: number,
  opts: { inComposer?: boolean; baseTextColor?: string; rowBg?: string } = {},
): {
  lines: Array<{ ansi: string; startCp: number; endCp: number; cols: number }>;
  totalCodePoints: number;
} {
  const w0 = Math.max(4, firstWidth);
  const wNext = Math.max(4, nextWidth);
  const tokens = tokenizeInput(plainText);

  const cps: string[] = [];
  const styles: string[] = [];
  const widths: number[] = [];

  for (const tok of tokens) {
    const style = tokenStyle(tok, {
      inComposer: opts.inComposer,
      baseTextColor: opts.baseTextColor,
    });
    for (const ch of tok.text) {
      cps.push(ch);
      styles.push(style);
      widths.push(ch === '\n' ? 0 : codePointWidth(ch.codePointAt(0)!));
    }
  }

  if (cps.length === 0) {
    return {
      lines: [{ ansi: '', startCp: 0, endCp: 0, cols: 0 }],
      totalCodePoints: 0,
    };
  }

  // Group contiguous non-space words and individual spaces for clean word-boundary wrapping
  const spans: Array<{ start: number; end: number; cols: number; isSpace: boolean }> = [];
  let k = 0;
  while (k < cps.length) {
    const isSpace = cps[k] === ' ' || cps[k] === '\n';
    let end = k + 1;
    let spanCols = widths[k]!;
    if (!isSpace) {
      while (end < cps.length && cps[end] !== ' ' && cps[end] !== '\n') {
        spanCols += widths[end]!;
        end++;
      }
    }
    spans.push({ start: k, end, cols: spanCols, isSpace });
    k = end;
  }

  const rawRanges: Array<{ start: number; end: number; cols: number }> = [];
  let lineStart = 0;
  let lineEnd = 0;
  let lineCols = 0;
  let currentLimit = w0;

  const flushLine = (nextStart: number): void => {
    rawRanges.push({ start: lineStart, end: lineEnd, cols: lineCols });
    lineStart = nextStart;
    lineEnd = nextStart;
    lineCols = 0;
    currentLimit = wNext;
  };

  for (const span of spans) {
    if (cps[span.start] === '\n') {
      // The break belongs to the line it ends, so the cursor can sit before or after it.
      lineEnd = span.end;
      flushLine(span.end);
      continue;
    }
    if (lineCols + span.cols <= currentLimit) {
      lineEnd = span.end;
      lineCols += span.cols;
      continue;
    }

    // Word doesn't fit on current non-empty line, and fits cleanly on a fresh line -> wrap before word
    if (lineCols > 0 && !span.isSpace && span.cols <= wNext) {
      flushLine(span.start);
      lineEnd = span.end;
      lineCols = span.cols;
      continue;
    }

    // Oversized single token or trailing space at limit -> split code-point by code-point
    for (let idx = span.start; idx < span.end; idx++) {
      const cw = widths[idx]!;
      if (lineCols > 0 && lineCols + cw > currentLimit) {
        flushLine(idx);
      }
      lineEnd = idx + 1;
      lineCols += cw;
    }
  }

  if (lineEnd > lineStart || rawRanges.length === 0 || cps.at(-1) === '\n') {
    rawRanges.push({ start: lineStart, end: lineEnd, cols: lineCols });
  }

  const rowBg = opts.rowBg ?? '';
  const lines = rawRanges.map((r) => {
    let ansi = '';
    let idx = r.start;
    while (idx < r.end) {
      const st = styles[idx]!;
      let runEnd = idx + 1;
      let runText = cps[idx]!;
      while (runEnd < r.end && styles[runEnd] === st) {
        runText += cps[runEnd]!;
        runEnd++;
      }
      ansi += `${rowBg}${st}${runText.replace('\n', '')}${ANSI.reset}${rowBg}`;
      idx = runEnd;
    }
    return {
      ansi,
      startCp: r.start,
      endCp: r.end,
      cols: r.cols,
    };
  });

  return { lines, totalCodePoints: cps.length };
}

export interface CockpitReaderState {
  title: string;
  subtitle: string;
  body: string;
  scrollTop: number;
}

export interface CockpitRenderState {
  snapshot: SessionSnapshot;
  target: DispatchTarget;
  inputBuffer: string;
  cursorIndex: number;
  scrollOffset: number;
  statusFlash?: string;
  reader?: CockpitReaderState;
  cols: number;
  rows: number;
}

export interface RenderedFrame {
  ansi: string;
  cursorRow: number;
  cursorCol: number;
  clampedScrollOffset?: number;
  clampedReaderScrollTop?: number;
}

function renderStatusBadge(status: string): string {
  switch (status) {
    case 'busy':
      return `${ANSI.yellow}◉ BUSY${ANSI.reset}`;
    case 'waiting':
      return `${ANSI.violet}${ANSI.bold}◆ WAITING${ANSI.reset}`;
    case 'limited':
      return `${ANSI.red}${ANSI.bold}⊘ LIMITED${ANSI.reset}`;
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

function slotLabel(actor: string, snapshot: SessionSnapshot): string {
  if (actor === 'claude' || actor === 'gemini') {
    return sanitizeInlineText(
      snapshot.agents[actor].profile?.displayName ?? actor,
    ).toUpperCase();
  }
  return sanitizeInlineText(actor).toUpperCase();
}

function tokenizeProseSegments(
  rawLine: string,
  baseColor: string,
): Array<{ text: string; style: string }> {
  const segments: Array<{ text: string; style: string }> = [];
  const push = (text: string, style: string): void => {
    if (!text) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.style === style) prev.text += text;
    else segments.push({ text, style });
  };

  const parts = rawLine.split(/(`[^`]+`)/g);
  for (const segment of parts) {
    if (segment.startsWith('`') && segment.endsWith('`') && segment.length >= 2) {
      const inner = segment.slice(1, -1);
      const firstWord = inner.trim().split(/\s+/)[0] ?? '';
      const style =
        firstWord.startsWith('/') && findCommand(firstWord)
          ? `${ANSI.bold}${ANSI.mint}`
          : ANSI.sky;
      push(inner, style);
      continue;
    }

    for (const word of segment.match(/\s+|\S+/g) ?? []) {
      if (/^\s+$/.test(word)) {
        push(word, baseColor);
        continue;
      }
      const clean = word.replace(/^[("'[]+|[.,;:!?)"'\]]+$/g, '');
      if (!clean) {
        push(word, baseColor);
        continue;
      }
      const lead = word.slice(0, word.indexOf(clean));
      const trail = word.slice(lead.length + clean.length);
      if (clean.startsWith('/') && clean.length > 1 && findCommand(clean)) {
        push(lead, baseColor);
        push(clean, `${ANSI.bold}${ANSI.mint}`);
        push(trail, baseColor);
      } else if (/^@(both|all|claude|alpha|gemini|agy|omega)$/i.test(clean)) {
        push(lead, baseColor);
        const lower = clean.toLowerCase();
        const tStyle =
          lower === '@claude' || lower === '@alpha'
            ? `${ANSI.bold}${ANSI.amber}`
            : lower === '@gemini' || lower === '@agy' || lower === '@omega'
              ? `${ANSI.bold}${ANSI.cyan}`
              : `${ANSI.bold}${ANSI.violet}`;
        push(clean, tStyle);
        push(trail, baseColor);
      } else {
        const subToks = tokenizeInput(clean);
        if (subToks.length === 1 && subToks[0]?.kind === 'path') {
          push(lead, baseColor);
          push(clean, ANSI.gold);
          push(trail, baseColor);
        } else {
          push(word, baseColor);
        }
      }
    }
  }
  return segments;
}

function formatInlineProseWithCommands(
  rawLine: string,
  baseColor: string,
): string {
  const trimmed = rawLine.trimStart();
  if (trimmed.startsWith('/') || trimmed.startsWith('@')) {
    const leadSpaces = rawLine.slice(0, rawLine.length - trimmed.length);
    return `${leadSpaces}${formatTokensAnsi(trimmed, baseColor)}`;
  }

  return tokenizeProseSegments(rawLine, baseColor)
    .map((s) => `${s.style}${s.text}${ANSI.reset}`)
    .join('');
}

function wrapProseParagraph(
  rawParagraph: string,
  firstWidth: number,
  nextWidth: number,
  baseColor: string,
): string[] {
  const safe = sanitizeInlineText(rawParagraph);
  if (!safe) return [''];
  if (safe.trimStart().startsWith('/') || safe.trimStart().startsWith('@')) {
    return wrapHighlightedText(safe, firstWidth, nextWidth, {
      baseTextColor: baseColor,
    }).lines.map((l) => l.ansi);
  }

  // Tokenize inline backtick code spans, /commands, @targets, and paths BEFORE wrapping
  // so multi-word backtick spans never split into orphaned backticks across wrapped lines.
  const segments = tokenizeProseSegments(safe, baseColor);
  const cps: string[] = [];
  const styles: string[] = [];
  const widths: number[] = [];
  for (const seg of segments) {
    for (const ch of seg.text) {
      cps.push(ch);
      styles.push(seg.style);
      widths.push(codePointWidth(ch.codePointAt(0)!));
    }
  }

  if (cps.length === 0) return [''];

  const spans: Array<{ start: number; end: number; cols: number; isSpace: boolean }> = [];
  let k = 0;
  while (k < cps.length) {
    const isSpace = cps[k] === ' ';
    let end = k + 1;
    let spanCols = widths[k]!;
    if (!isSpace) {
      while (end < cps.length && cps[end] !== ' ') {
        spanCols += widths[end]!;
        end++;
      }
    }
    spans.push({ start: k, end, cols: spanCols, isSpace });
    k = end;
  }

  const w0 = Math.max(8, firstWidth);
  const wNext = Math.max(8, nextWidth);
  const ranges: Array<{ start: number; end: number }> = [];
  let lineStart = 0;
  let lineEnd = 0;
  let lineCols = 0;
  let limit = w0;

  const pushLine = (nextStart: number): void => {
    let trimmedEnd = lineEnd;
    while (trimmedEnd > lineStart && cps[trimmedEnd - 1] === ' ') trimmedEnd--;
    ranges.push({ start: lineStart, end: trimmedEnd });
    lineStart = nextStart;
    lineEnd = nextStart;
    lineCols = 0;
    limit = wNext;
  };

  for (const span of spans) {
    if (span.isSpace) {
      if (lineCols === 0) {
        lineStart = span.end;
        lineEnd = span.end;
        continue;
      }
      if (lineCols + span.cols <= limit) {
        lineEnd = span.end;
        lineCols += span.cols;
      } else {
        pushLine(span.end);
      }
      continue;
    }

    if (lineCols + span.cols <= limit) {
      lineEnd = span.end;
      lineCols += span.cols;
      continue;
    }

    if (lineCols > 0 && span.cols <= wNext) {
      pushLine(span.start);
      lineEnd = span.end;
      lineCols = span.cols;
      continue;
    }

    for (let idx = span.start; idx < span.end; idx++) {
      const cw = widths[idx]!;
      if (lineCols > 0 && lineCols + cw > limit) {
        pushLine(idx);
      }
      lineEnd = idx + 1;
      lineCols += cw;
    }
  }

  if (lineEnd > lineStart || ranges.length === 0) {
    let trimmedEnd = lineEnd;
    while (trimmedEnd > lineStart && cps[trimmedEnd - 1] === ' ') trimmedEnd--;
    ranges.push({ start: lineStart, end: trimmedEnd });
  }

  return ranges.map((r) => {
    let ansi = '';
    let idx = r.start;
    while (idx < r.end) {
      const st = styles[idx]!;
      let runEnd = idx + 1;
      let runText = cps[idx]!;
      while (runEnd < r.end && styles[runEnd] === st) {
        runText += cps[runEnd]!;
        runEnd++;
      }
      ansi += `${st}${runText}${ANSI.reset}`;
      idx = runEnd;
    }
    return ansi;
  });
}

function formatMessageLines(
  msg: PeerMessage,
  msgNumber: number,
  maxWidth: number,
  snapshot: SessionSnapshot,
): string[] {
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
      : `${fromColor}${ANSI.bold}${slotLabel(msg.from, snapshot)}${ANSI.reset}${ANSI.gray}→${slotLabel(msg.to, snapshot)}${ANSI.reset}`;

  const kindTag =
    msg.kind === 'user_prompt' || msg.kind === 'system_notice'
      ? ''
      : ` ${ANSI.dim}[${sanitizeInlineText(msg.kind)}]${ANSI.reset}`;

  const headPrefix = `${ANSI.muted}${time}${ANSI.reset} ${route}${kindTag} `;
  const prefixCols = visibleLength(headPrefix);
  const contIndent = '         ';
  const firstSummaryCols = Math.max(14, maxWidth - prefixCols);
  const contSummaryCols = Math.max(14, maxWidth - contIndent.length);

  const safeSummary = sanitizeInlineText(msg.summary);
  const wrappedSummary = wrapProseParagraph(
    safeSummary,
    firstSummaryCols,
    contSummaryCols,
    ANSI.white,
  );

  const out: string[] = [];
  wrappedSummary.forEach((line, idx) => {
    out.push(
      truncateVisible(
        idx === 0 ? `${headPrefix}${line}` : `${contIndent}${line}`,
        maxWidth,
      ),
    );
  });

  // Word-wrapped multi-line body preview (up to 3 lines) with /msg #N reader pointer for long messages
  const cleanBody = sanitizeMultilineText(msg.body || '').trim();
  if (
    cleanBody &&
    sanitizeInlineText(cleanBody) !== safeSummary &&
    maxWidth > 28
  ) {
    const bodyPrefix = `         ${ANSI.muted}│${ANSI.reset} `;
    const bodyAvail = Math.max(14, maxWidth - 11);
    const wrappedBody: string[] = [];
    for (const para of cleanBody.split('\n')) {
      const trimmedPara = para.trim();
      if (!trimmedPara) continue;
      wrappedBody.push(
        ...wrapProseParagraph(trimmedPara, bodyAvail, bodyAvail, ANSI.silver),
      );
    }

    const previewCap = 3;
    for (const bLine of wrappedBody.slice(0, previewCap)) {
      out.push(truncateVisible(`${bodyPrefix}${bLine}`, maxWidth));
    }
    if (wrappedBody.length > previewCap) {
      const extra = wrappedBody.length - previewCap;
      out.push(
        truncateVisible(
          `         ${ANSI.muted}↳ +${extra} more line(s) · type ${ANSI.reset}${ANSI.bold}${ANSI.mint}/msg ${msgNumber}${ANSI.reset}${ANSI.muted} to read full message${ANSI.reset}`,
          maxWidth,
        ),
      );
    }
  }

  if (msg.filesChanged && msg.filesChanged.length > 0 && maxWidth > 24) {
    const safeFiles = msg.filesChanged.map((f) => sanitizeInlineText(f)).join(', ');
    out.push(
      truncateVisible(
        `         ${ANSI.muted}↳ files:${ANSI.reset} ${ANSI.gold}${safeFiles}${ANSI.reset}`,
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
  const divider = padVisible(
    `${ANSI.muted}${'─'.repeat(Math.max(4, colWidth - 1))}${ANSI.reset}`,
    colWidth,
  );

  const queued = snapshot.queuedPrompts ?? [];
  const queueLines: string[] = [];
  if (queued.length > 0) {
    queueLines.push(
      padVisible(
        `${ANSI.bold}${ANSI.yellow}PROMPT QUEUE (${queued.length})${ANSI.reset} ${ANSI.muted}· /queue${ANSI.reset}`,
        colWidth,
      ),
    );
    for (let i = 0; i < Math.min(2, queued.length); i++) {
      const q = queued[i]!;
      const qTarget = slotLabel(q.agent, snapshot);
      queueLines.push(
        padVisible(
          `${ANSI.yellow}#${i + 1}${ANSI.reset} ${ANSI.muted}→${ANSI.reset}${ANSI.cyan}@${qTarget}${ANSI.reset} ${sanitizeInlineText(q.text)}`,
          colWidth,
        ),
      );
    }
  }

  const radar = snapshot.radar;
  const radarLines: string[] = [];

  radarLines.push(
    padVisible(
      `${ANSI.bold}${ANSI.cyan}GIT COLLISION RADAR${ANSI.reset}`,
      colWidth,
    ),
  );

  if (radar && radar.claimConflicts.length > 0) {
    for (const conflict of radar.claimConflicts.slice(0, 2)) {
      radarLines.push(
        padVisible(
          `${ANSI.red}⚠ OVERLAP:${ANSI.reset} ${ANSI.gold}${sanitizeInlineText(conflict)}${ANSI.reset}`,
          colWidth,
        ),
      );
    }
  }

  const claudeClaims = snapshot.agents.claude.claimedFiles.map(sanitizeInlineText);
  const geminiClaims = snapshot.agents.gemini.claimedFiles.map(sanitizeInlineText);
  const cLabel = sanitizeInlineText(
    snapshot.agents.claude.profile?.displayName ?? 'Claude',
  );
  const gLabel = sanitizeInlineText(
    snapshot.agents.gemini.profile?.displayName ?? 'Gemini',
  );

  radarLines.push(
    padVisible(
      `${ANSI.amber}▪ ${cLabel}:${ANSI.reset} ${
        claudeClaims.length > 0
          ? `${ANSI.gold}${claudeClaims.join(', ')}${ANSI.reset}`
          : `${ANSI.muted}(no claims)${ANSI.reset}`
      }`,
      colWidth,
    ),
  );
  radarLines.push(
    padVisible(
      `${ANSI.cyan}▪ ${gLabel}:${ANSI.reset} ${
        geminiClaims.length > 0
          ? `${ANSI.gold}${geminiClaims.join(', ')}${ANSI.reset}`
          : `${ANSI.muted}(no claims)${ANSI.reset}`
      }`,
      colWidth,
    ),
  );

  if (radar && radar.dirtyFiles.length > 0) {
    for (const f of radar.dirtyFiles.slice(0, 3)) {
      const ownerId = f.claimedBy[0];
      const ownerLabel =
        ownerId === 'claude' || ownerId === 'gemini'
          ? sanitizeInlineText(
              snapshot.agents[ownerId].profile?.displayName ?? ownerId,
            )
          : 'claimed';
      const badge =
        f.state === 'conflict'
          ? `${ANSI.red}!CONFLICT${ANSI.reset}`
          : f.state === 'claimed'
            ? `${ANSI.green}${ownerLabel}${ANSI.reset}`
            : `${ANSI.yellow}unclaimed${ANSI.reset}`;
      radarLines.push(
        padVisible(
          `  ${ANSI.gray}${sanitizeInlineText(f.gitCode.trim() || 'M')}${ANSI.reset} ${ANSI.gold}${sanitizeInlineText(f.path)}${ANSI.reset} ${ANSI.muted}(${badge}${ANSI.muted})${ANSI.reset}`,
          colWidth,
        ),
      );
    }
  } else {
    radarLines.push(
      padVisible(`${ANSI.muted}  working tree clean${ANSI.reset}`, colWidth),
    );
  }

  const boardLines: string[] = [];
  boardLines.push(
    padVisible(
      `${ANSI.bold}${ANSI.amber}SQUAD BLACKBOARD (${snapshot.board.length})${ANSI.reset}`,
      colWidth,
    ),
  );

  if (snapshot.board.length === 0) {
    boardLines.push(
      padVisible(
        `  ${ANSI.bold}${ANSI.mint}/split${ANSI.reset}${ANSI.muted}, ${ANSI.reset}${ANSI.bold}${ANSI.mint}/duel${ANSI.reset}${ANSI.muted}, ${ANSI.reset}${ANSI.bold}${ANSI.mint}/baton${ANSI.reset}${ANSI.muted} or MCP squad_board${ANSI.reset}`,
        colWidth,
      ),
    );
  } else {
    const totalBoard = snapshot.board.length;
    const recentSlice = snapshot.board.slice(-5).reverse();
    recentSlice.forEach((item, revIdx) => {
      const num = totalBoard - revIdx;
      const icon =
        item.kind === 'baton'
          ? `${ANSI.yellow}⚑`
          : item.kind === 'contract'
            ? `${ANSI.cyan}◈`
            : item.kind === 'finding'
              ? `${ANSI.red}◉`
              : `${ANSI.green}▫`;
      boardLines.push(
        padVisible(
          `${icon}${ANSI.reset} ${ANSI.muted}#${num}${ANSI.reset} ${ANSI.white}[${sanitizeInlineText(item.kind)}]${ANSI.reset} ${sanitizeInlineText(item.title)}`,
          colWidth,
        ),
      );
    });
  }

  const topBlock =
    queueLines.length > 0 ? [...queueLines, divider, ...radarLines] : radarLines;

  let lines: string[];
  if (maxRows < 6 || topBlock.length + 1 + boardLines.length <= maxRows) {
    lines = [...topBlock, divider, ...boardLines];
  } else {
    // Guarantee Blackboard always stays visible even in compact 12-row panes
    const boardBudget = Math.max(
      2,
      Math.min(boardLines.length, Math.floor((maxRows - 1) * 0.4)),
    );
    const topBudget = Math.max(3, maxRows - 1 - boardBudget);
    lines = [
      ...topBlock.slice(0, topBudget),
      divider,
      ...boardLines.slice(0, boardBudget),
    ];
  }

  while (lines.length < maxRows) {
    lines.push(' '.repeat(colWidth));
  }
  return lines.slice(0, maxRows);
}

function renderReaderModal(
  reader: CockpitReaderState,
  cols: number,
  rows: number,
): RenderedFrame {
  const safeTitle = sanitizeInlineText(reader.title);
  const safeSubtitle = sanitizeInlineText(reader.subtitle);
  const header =
    ` ${ANSI.bold}${ANSI.cyan}◆ READER${ANSI.reset} ` +
    `${ANSI.white}${ANSI.bold}${safeTitle}${ANSI.reset}` +
    (safeSubtitle ? ` ${ANSI.muted}│${ANSI.reset} ${ANSI.gray}${safeSubtitle}${ANSI.reset}` : '');
  const row1 = `${ANSI.bgBar}${padVisible(header, cols)}${ANSI.reset}`;
  const row2 = `${ANSI.muted}${'─'.repeat(cols)}${ANSI.reset}`;

  const bodyHeight = Math.max(2, rows - 3);
  const contentWidth = Math.max(20, cols - 4);
  const cleanBody = sanitizeMultilineText(reader.body || '(empty)');

  const wrappedLines: string[] = [];
  let inCodeFence = false;
  for (const rawLine of cleanBody.split('\n')) {
    if (rawLine.trimStart().startsWith('```')) {
      inCodeFence = !inCodeFence;
      wrappedLines.push(`${ANSI.muted}${rawLine}${ANSI.reset}`);
      continue;
    }
    if (!rawLine.trim()) {
      wrappedLines.push('');
      continue;
    }
    if (inCodeFence) {
      wrappedLines.push(
        ...wrapProseParagraph(rawLine, contentWidth, contentWidth, ANSI.sky),
      );
      continue;
    }
    if (/^#{1,3}\s/.test(rawLine)) {
      wrappedLines.push(
        ...wrapProseParagraph(
          rawLine,
          contentWidth,
          contentWidth,
          `${ANSI.bold}${ANSI.amber}`,
        ),
      );
      continue;
    }
    wrappedLines.push(
      ...wrapProseParagraph(rawLine, contentWidth, contentWidth, ANSI.white),
    );
  }

  if (wrappedLines.length === 0) {
    wrappedLines.push(`${ANSI.muted}(empty)${ANSI.reset}`);
  }

  const maxScroll = Math.max(0, wrappedLines.length - bodyHeight);
  const top = Math.max(0, Math.min(reader.scrollTop, maxScroll));
  const slice = wrappedLines.slice(top, top + bodyHeight);

  const thumbSize =
    wrappedLines.length <= bodyHeight
      ? bodyHeight
      : Math.max(1, Math.round((bodyHeight / wrappedLines.length) * bodyHeight));
  const thumbStart =
    maxScroll === 0
      ? 0
      : Math.min(
          bodyHeight - thumbSize,
          Math.round((top / maxScroll) * (bodyHeight - thumbSize)),
        );

  const bodyRows: string[] = [];
  for (let i = 0; i < bodyHeight; i++) {
    const line = slice[i] ?? '';
    const barChar =
      i >= thumbStart && i < thumbStart + thumbSize
        ? `${ANSI.cyan}┃${ANSI.reset}`
        : `${ANSI.muted}│${ANSI.reset}`;
    bodyRows.push(`${padVisible(`  ${line}`, cols - 2)} ${barChar}`);
  }

  const endLine = Math.min(wrappedLines.length, top + bodyHeight);
  const footer =
    ` ${ANSI.bold}${ANSI.mint}Esc${ANSI.reset}${ANSI.gray}/q: close${ANSI.reset} ` +
    `${ANSI.muted}│${ANSI.reset} ${ANSI.gray}↑↓ PgUp/PgDn Home/End: scroll${ANSI.reset} ` +
    `${ANSI.muted}│${ANSI.reset} ${ANSI.cyan}Lines ${top + 1}–${endLine} of ${wrappedLines.length}${ANSI.reset}`;
  const footerRow = `${ANSI.bgBar}${padVisible(footer, cols)}${ANSI.reset}`;

  const allRows = [row1, row2, ...bodyRows, footerRow];
  const ansi =
    '\x1b[H' +
    allRows.map((line) => `\x1b[2K${line}`).join('\r\n') +
    `\x1b[${allRows.length};${cols}H`;

  return {
    ansi,
    cursorRow: allRows.length,
    cursorCol: cols,
    clampedReaderScrollTop: top,
  };
}

function buildLiveCommandHint(safeInput: string): string | null {
  const trimmed = safeInput.trimStart();
  if (!trimmed.startsWith('/')) return null;
  const firstSpace = trimmed.search(/\s/);
  const cmdWord = firstSpace === -1 ? trimmed.slice(1) : trimmed.slice(1, firstSpace);
  const exact = findCommand(cmdWord);
  if (exact) {
    const argStr = exact.args ? ` ${ANSI.sky}${exact.args}${ANSI.reset}` : '';
    const tuiNote =
      firstSpace === -1 && completeCommand(cmdWord, 'cockpit').length > 1
        ? ` ${ANSI.muted}(Tab cycles matches)${ANSI.reset}`
        : '';
    return ` ${ANSI.bold}${ANSI.mint}/${exact.name}${ANSI.reset}${argStr} ${ANSI.muted}—${ANSI.reset} ${ANSI.silver}${exact.description}${ANSI.reset}${tuiNote}`;
  }

  if (firstSpace === -1) {
    const matches = completeCommand(cmdWord, 'cockpit');
    if (matches.length > 0) {
      const chips = matches
        .slice(0, 6)
        .map((m) => `${ANSI.bold}${ANSI.mint}/${m.name}${ANSI.reset}`)
        .join('  ');
      return ` ${ANSI.muted}Tab complete:${ANSI.reset} ${chips}`;
    }
  }

  return ` ${ANSI.red}⚠ Unknown command "/${sanitizeInlineText(cmdWord)}"${ANSI.reset} ${ANSI.muted}— press Tab or type${ANSI.reset} ${ANSI.bold}${ANSI.mint}/help${ANSI.reset}`;
}

export function renderCockpitFrame(state: CockpitRenderState): RenderedFrame {
  const cols = Math.max(48, state.cols || 100);
  const rows = Math.max(7, state.rows || 14);

  if (state.reader) {
    return renderReaderModal(state.reader, cols, rows);
  }

  const { snapshot } = state;

  const repoName = sanitizeInlineText(
    path.basename(snapshot.workspaceRoot) || 'workspace',
  );
  const branch = sanitizeInlineText(
    snapshot.radar?.isGitRepo ? snapshot.radar.branch : 'no-git',
  );
  const relay = snapshot.relay;

  const relayTag = !relay.enabled
    ? `${ANSI.red}PAUSED${ANSI.reset}`
    : relay.pausedReason === 'hop_limit_reached'
      ? `${ANSI.yellow}CAP ${relay.hopCount}/${relay.maxHops}${ANSI.reset}`
      : relay.conserveClaude
        ? `${ANSI.yellow}QUOTA-SHIELD${ANSI.reset}`
        : `${ANSI.green}AUTO${ANSI.reset}`;

  const qCount = snapshot.queuedPrompts?.length ?? 0;
  const queueTag =
    qCount > 0
      ? ` ${ANSI.muted}│${ANSI.reset} ${ANSI.yellow}QUEUE:${qCount}${ANSI.reset}`
      : '';
  // Never keep raw dashboard URLs in the long-lived header; `/web` mints a fresh single-use sign-in link
  const webTag = snapshot.webUrl
    ? ` ${ANSI.muted}│${ANSI.reset} ${ANSI.bold}${ANSI.mint}/web${ANSI.reset}`
    : '';

  // Row 1: Top Header
  const headerContent =
    ` ${ANSI.bold}${ANSI.cyan}◆ DEV-SQUAD${ANSI.reset} ` +
    `${ANSI.white}${repoName}${ANSI.muted}:${branch}${ANSI.reset} ` +
    `${ANSI.muted}│${ANSI.reset} ${ANSI.gray}${snapshot.lineup.toUpperCase()}${ANSI.reset} ` +
    `${ANSI.muted}│${ANSI.reset} HOPS ${renderHopGauge(relay.hopCount, relay.maxHops)} [${relayTag}]` +
    queueTag +
    webTag;
  const row1 = `${ANSI.bgBar}${padVisible(headerContent, cols)}${ANSI.reset}`;

  // Row 2: Dual Agent Status + Reason / Rescue Hint + Radar Pulse
  const cState = snapshot.agents.claude;
  const gState = snapshot.agents.gemini;
  const cName = sanitizeInlineText(cState.profile?.displayName ?? 'Claude');
  const gName = sanitizeInlineText(gState.profile?.displayName ?? 'Gemini');

  const formatAgentSlotSummary = (
    name: string,
    color: string,
    agentState: SessionSnapshot['agents']['claude'],
  ): string => {
    const base = `${color}${ANSI.bold}${name}${ANSI.reset} ${renderStatusBadge(agentState.status)}`;
    if (agentState.status === 'limited') {
      const reason = agentState.statusReason
        ? `${sanitizeInlineText(agentState.statusReason)} · `
        : '';
      return `${base} ${ANSI.red}(${reason}run ${ANSI.bold}${ANSI.mint}/baton${ANSI.reset}${ANSI.red})${ANSI.reset}`;
    }
    if (agentState.status === 'waiting') {
      const reason = agentState.statusReason
        ? sanitizeInlineText(agentState.statusReason)
        : 'dialog open';
      return `${base} ${ANSI.violet}(${reason})${ANSI.reset}`;
    }
    return `${base} ${ANSI.muted}(${agentState.claimedFiles.length} claims)${ANSI.reset}`;
  };

  const conflictCount = snapshot.radar?.claimConflicts.length ?? 0;
  const unclaimedCount = snapshot.radar?.undeclaredEdits.length ?? 0;
  const radarBadge =
    conflictCount > 0
      ? `${ANSI.red}${ANSI.bold}⚠ ${conflictCount} COLLISION${ANSI.reset}`
      : unclaimedCount > 0
        ? `${ANSI.yellow}△ ${unclaimedCount} UNCLAIMED DIRTY${ANSI.reset}`
        : `${ANSI.green}✓ RADAR CLEAN${ANSI.reset}`;

  const statusLine =
    ` ${formatAgentSlotSummary(cName, ANSI.amber, cState)}  ` +
    `${ANSI.muted}│${ANSI.reset}  ` +
    `${formatAgentSlotSummary(gName, ANSI.cyan, gState)}  ` +
    `${ANSI.muted}│${ANSI.reset}  ${radarBadge}`;
  const statusRows =
    visibleLength(statusLine) <= cols
      ? [padVisible(statusLine, cols)]
      : [
          padVisible(
            ` ${formatAgentSlotSummary(cName, ANSI.amber, cState)}  ${ANSI.muted}│${ANSI.reset}  ${radarBadge}`,
            cols,
          ),
          padVisible(` ${formatAgentSlotSummary(gName, ANSI.cyan, gState)}`, cols),
        ];

  // Separator after header + status rows
  const sepRow = `${ANSI.muted}${'─'.repeat(cols)}${ANSI.reset}`;

  // Multi-line Word-Wrapped & Syntax-Highlighted Prompt Bar (compute first so bodyHeight adapts!)
  const targetLabel =
    state.target === 'both'
      ? `${ANSI.violet}${ANSI.bold}[@BOTH ▸]${ANSI.reset}`
      : state.target === 'claude'
        ? `${ANSI.amber}${ANSI.bold}[@${cName.toUpperCase()} ▸]${ANSI.reset}`
        : `${ANSI.cyan}${ANSI.bold}[@${gName.toUpperCase()} ▸]${ANSI.reset}`;

  const prefix = ` ${targetLabel} `;
  const prefixCols = visibleLength(prefix);
  const contPrefix = `${' '.repeat(Math.max(1, prefixCols - 2))}${ANSI.muted}↳${ANSI.reset} `;
  const availInputCols = Math.max(10, cols - prefixCols - 1);

  const safeInput = sanitizeMultilineText(state.inputBuffer);
  const wrappedPrompt = wrapHighlightedText(
    safeInput,
    availInputCols,
    availInputCols,
    { inComposer: true, baseTextColor: ANSI.white, rowBg: ANSI.bgPrompt },
  );

  const clampedCursor = Math.max(
    0,
    Math.min(state.cursorIndex, wrappedPrompt.totalCodePoints),
  );
  const inputCodePoints = Array.from(safeInput);

  // Locate exact wrapped visual line & column for clampedCursor
  let cursorWrapLine = wrappedPrompt.lines.length - 1;
  let cursorColInLine = wrappedPrompt.lines[cursorWrapLine]!.cols;

  for (let li = 0; li < wrappedPrompt.lines.length; li++) {
    const ln = wrappedPrompt.lines[li]!;
    if (clampedCursor < ln.endCp || (clampedCursor === ln.endCp && li === wrappedPrompt.lines.length - 1)) {
      cursorWrapLine = li;
      let colSum = 0;
      for (let ci = ln.startCp; ci < clampedCursor; ci++) {
        colSum += codePointWidth(inputCodePoints[ci]!.codePointAt(0)!);
      }
      cursorColInLine = colSum;
      break;
    }
  }

  const maxPromptRows = Math.max(1, Math.min(4, Math.floor((rows - 5) / 2) || 1));
  const visiblePromptCount = Math.min(maxPromptRows, wrappedPrompt.lines.length);
  let promptWinStart = 0;
  if (cursorWrapLine >= visiblePromptCount) {
    promptWinStart = cursorWrapLine - visiblePromptCount + 1;
  }
  const visiblePromptSlice = wrappedPrompt.lines.slice(
    promptWinStart,
    promptWinStart + visiblePromptCount,
  );

  const inputRows = visiblePromptSlice.map((ln, idx) => {
    const actualLineIdx = promptWinStart + idx;
    const rowLead = actualLineIdx === 0 ? prefix : contPrefix;
    const used = prefixCols + ln.cols;
    const padSpaces = Math.max(0, cols - used);
    return `${ANSI.bgPrompt}${rowLead}${ln.ansi}${' '.repeat(padSpaces)}${ANSI.reset}`;
  });

  // Body rows adjust automatically as multi-line wrapped input or wrapped status rows grow
  const topChromeRows = 1 + statusRows.length + 1;
  const bodyHeight = Math.max(2, rows - topChromeRows - 1 - inputRows.length);
  const twoColumn = cols >= 96 && bodyHeight >= 4;
  const rightWidth = twoColumn ? Math.min(44, Math.floor(cols * 0.35)) : 0;
  const leftWidth = twoColumn ? cols - rightWidth - 3 : cols - 1;

  const allFeedLines: string[] = [];
  if (snapshot.recentMessages.length === 0) {
    allFeedLines.push(
      `  ${ANSI.muted}Squad channel ready. Type a prompt or run${ANSI.reset} ` +
        `${ANSI.bold}${ANSI.mint}/split${ANSI.reset}${ANSI.muted},${ANSI.reset} ` +
        `${ANSI.bold}${ANSI.mint}/duel${ANSI.reset}${ANSI.muted},${ANSI.reset} ` +
        `${ANSI.bold}${ANSI.mint}/review${ANSI.reset}${ANSI.muted},${ANSI.reset} ` +
        `${ANSI.bold}${ANSI.mint}/baton${ANSI.reset}${ANSI.muted},${ANSI.reset} ` +
        `${ANSI.bold}${ANSI.mint}/web${ANSI.reset}`,
    );
  } else {
    snapshot.recentMessages.forEach((msg, idx) => {
      allFeedLines.push(
        ...formatMessageLines(msg, idx + 1, leftWidth, snapshot),
      );
    });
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

  // Hint / Live Command Signature / Flash Bar
  const liveCmdHint = buildLiveCommandHint(safeInput);
  const defaultHints =
    ` ${ANSI.gray}Tab:complete/target${ANSI.reset} ${ANSI.muted}│${ANSI.reset} ` +
    `${ANSI.bold}${ANSI.mint}/split${ANSI.reset}  ` +
    `${ANSI.bold}${ANSI.mint}/duel${ANSI.reset}  ` +
    `${ANSI.bold}${ANSI.mint}/review${ANSI.reset}  ` +
    `${ANSI.bold}${ANSI.mint}/baton${ANSI.reset}  ` +
    `${ANSI.bold}${ANSI.mint}/queue${ANSI.reset}  ` +
    `${ANSI.bold}${ANSI.mint}/msg${ANSI.reset}  ` +
    `${ANSI.bold}${ANSI.mint}/board${ANSI.reset}  ` +
    `${ANSI.bold}${ANSI.mint}/idle${ANSI.reset}  ` +
    `${ANSI.bold}${ANSI.mint}/web${ANSI.reset}  ` +
    `${ANSI.bold}${ANSI.mint}/exit${ANSI.reset}`;

  const flashLine = liveCmdHint
    ? liveCmdHint
    : state.statusFlash
      ? ` ${ANSI.cyan}▸${ANSI.reset} ${formatInlineProseWithCommands(sanitizeInlineText(state.statusFlash), ANSI.cyan)}`
      : defaultHints;
  const hintRow = `${ANSI.bgBar}${padVisible(flashLine, cols)}${ANSI.reset}`;

  const allRows = [row1, ...statusRows, sepRow, ...bodyRows, hintRow, ...inputRows];
  const cursorRowInPrompt = cursorWrapLine - promptWinStart;
  const cursorRow = topChromeRows + bodyRows.length + 1 + cursorRowInPrompt + 1;
  const cursorCol = Math.min(cols, prefixCols + cursorColInLine + 1);

  const ansi =
    '\x1b[H' +
    allRows.map((line) => `\x1b[2K${line}`).join('\r\n') +
    `\x1b[${cursorRow};${cursorCol}H`;

  return {
    ansi,
    cursorRow,
    cursorCol,
    clampedScrollOffset: clampedOffset,
  };
}
