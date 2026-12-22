import { COMMANDS } from '../shared/commands.js';
import type { SessionSnapshot } from '../shared/protocol.js';

function escapeHtmlJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (ch) => {
    switch (ch) {
      case '<': return '\\u003c';
      case '>': return '\\u003e';
      case '&': return '\\u0026';
      case '\u2028': return '\\u2028';
      default: return '\\u2029';
    }
  });
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderMissionControlHtml(initialSnapshot: SessionSnapshot): string {
  const bootstrapJson = escapeHtmlJson(initialSnapshot);
  const commandsJson = escapeHtmlJson(COMMANDS);
  const safeTitleSession = escapeHtmlText(initialSnapshot.sessionId);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>dev-squad · Flight Deck (${safeTitleSession})</title>
  <style>
    :root {
      color-scheme: dark;
      --deck-canvas: #0b0d10;
      --deck-panel: #11141a;
      --deck-raised: #161b23;
      --deck-overlay: #1c222d;
      --deck-inset: #07090c;
      --deck-edge: rgba(255, 255, 255, 0.075);
      --deck-edge-strong: rgba(255, 255, 255, 0.15);
      --deck-focus: rgba(79, 209, 197, 0.46);

      --ink-primary: #eef2f6;
      --ink-secondary: #b2bccb;
      --ink-tertiary: #8d99ab;
      --ink-muted: #7c889a;

      --sig-alpha: #e5a952;
      --sig-alpha-soft: rgba(229, 169, 82, 0.14);
      --sig-omega: #4fd1c5;
      --sig-omega-soft: rgba(79, 209, 197, 0.14);
      --sig-ok: #3ecf8e;
      --sig-ok-soft: rgba(62, 207, 142, 0.14);
      --sig-warn: #f59e0b;
      --sig-warn-soft: rgba(245, 158, 11, 0.14);
      --sig-waiting: #c084fc;
      --sig-waiting-soft: rgba(192, 132, 252, 0.16);
      --sig-conflict: #fb7185;
      --sig-conflict-soft: rgba(251, 113, 133, 0.16);

      /* Unified Command & Token Syntax Palette (shared with Cockpit TUI) */
      --tok-cmd: #5eead4;
      --tok-cmd-bg: rgba(94, 234, 212, 0.14);
      --tok-err: #fb7185;
      --tok-err-bg: rgba(251, 113, 133, 0.16);
      --tok-target-both: #c4b5fd;
      --tok-target-both-bg: rgba(196, 181, 253, 0.15);
      --tok-arg: #93c5fd;
      --tok-path: #fcd34d;
      --tok-path-bg: rgba(252, 211, 77, 0.11);
      --tok-code-bg: rgba(255, 255, 255, 0.07);

      --font-sans: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --font-mono: "JetBrains Mono", "Geist Mono", "SF Mono", ui-monospace, monospace;
      --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
    }

    * {
      box-sizing: border-box;
      scrollbar-width: thin;
      scrollbar-color: #2a313d transparent;
    }

    html, body {
      margin: 0;
      padding: 0;
      background: var(--deck-canvas);
      color: var(--ink-primary);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
      height: 100%;
    }

    .tabular { font-variant-numeric: tabular-nums; }
    .mono { font-family: var(--font-mono); }

    .shell {
      display: grid;
      grid-template-rows: auto auto 1fr auto auto auto;
      height: 100vh;
      max-width: 1640px;
      margin: 0 auto;
      padding: 12px 16px;
      gap: 12px;
    }

    /* Top Bar */
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 8px 12px;
      background: var(--deck-panel);
      border: 1px solid var(--deck-edge);
      border-radius: 10px;
    }

    .brand-group {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }

    .brand-mark {
      font-family: var(--font-mono);
      font-weight: 700;
      font-size: 13px;
      letter-spacing: -0.02em;
      padding: 4px 8px;
      border-radius: 6px;
      background: var(--deck-raised);
      border: 1px solid var(--deck-edge-strong);
      color: var(--ink-primary);
      white-space: nowrap;
    }

    .workspace-meta {
      display: flex;
      align-items: center;
      gap: 8px;
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--ink-secondary);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-family: var(--font-mono);
      font-size: 11px;
      font-weight: 500;
      padding: 3px 8px;
      border-radius: 6px;
      border: 1px solid var(--deck-edge);
      background: var(--deck-raised);
      color: var(--ink-secondary);
      white-space: nowrap;
    }

    .pill.live {
      color: var(--sig-ok);
      border-color: rgba(62, 207, 142, 0.28);
      background: var(--sig-ok-soft);
    }

    .pill.warn {
      color: var(--sig-warn);
      border-color: rgba(245, 158, 11, 0.3);
      background: var(--sig-warn-soft);
    }

    .pill.waiting {
      color: var(--sig-waiting);
      border-color: rgba(192, 132, 252, 0.34);
      background: var(--sig-waiting-soft);
    }

    .pill.conflict {
      color: var(--sig-conflict);
      border-color: rgba(251, 113, 133, 0.36);
      background: var(--sig-conflict-soft);
    }

    .pill.ended {
      color: var(--ink-tertiary);
      border-color: var(--deck-edge);
      background: var(--deck-raised);
    }

    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: currentColor;
      display: inline-block;
    }

    .dot.pulse {
      animation: pulse 1.4s infinite ease-in-out;
    }

    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.38; transform: scale(0.86); }
    }

    @media (prefers-reduced-motion: reduce) {
      .dot.pulse { animation: none; }
    }

    /* Signature Element: Relay Circuit & Dual Slot Strip */
    .relay-strip {
      display: grid;
      grid-template-columns: 1fr 340px 1fr;
      gap: 12px;
      align-items: stretch;
    }

    @media (max-width: 1100px) {
      .relay-strip {
        grid-template-columns: 1fr;
      }
    }

    .agent-card {
      background: var(--deck-panel);
      border: 1px solid var(--deck-edge);
      border-radius: 10px;
      padding: 12px 16px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .agent-card.alpha { border-left: 2px solid var(--sig-alpha); }
    .agent-card.omega { border-left: 2px solid var(--sig-omega); }

    .agent-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    .agent-name {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 600;
      font-size: 15px;
      letter-spacing: -0.01em;
    }

    .agent-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }

    .slot-badge {
      font-family: var(--font-mono);
      font-size: 10px;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 4px;
      letter-spacing: 0.04em;
    }

    .slot-badge.alpha {
      color: var(--sig-alpha);
      background: var(--sig-alpha-soft);
    }

    .slot-badge.omega {
      color: var(--sig-omega);
      background: var(--sig-omega-soft);
    }

    .agent-role {
      font-size: 12px;
      color: var(--ink-tertiary);
    }

    .status-reason-banner {
      font-family: var(--font-mono);
      font-size: 11px;
      padding: 6px 8px;
      border-radius: 6px;
      border: 1px solid var(--deck-edge);
      background: var(--deck-inset);
      color: var(--ink-secondary);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    .status-reason-banner.limited {
      border-color: rgba(251, 113, 133, 0.35);
      background: var(--sig-conflict-soft);
      color: #fecdd3;
    }

    .status-reason-banner.waiting {
      border-color: rgba(192, 132, 252, 0.35);
      background: var(--sig-waiting-soft);
      color: #e9d5ff;
    }

    .agent-claims {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 2px;
    }

    .claim-chip {
      font-family: var(--font-mono);
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 4px;
      background: var(--deck-inset);
      border: 1px solid var(--deck-edge);
      color: var(--tok-path);
    }

    .relay-bridge {
      background: var(--deck-panel);
      border: 1px solid var(--deck-edge);
      border-radius: 10px;
      padding: 12px 16px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 10px;
    }

    .hop-header {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
    }

    .hop-label {
      font-family: var(--font-mono);
      font-size: 11px;
      font-weight: 500;
      letter-spacing: 0.06em;
      color: var(--ink-tertiary);
      text-transform: uppercase;
    }

    .hop-hero {
      font-family: var(--font-mono);
      font-size: 22px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      letter-spacing: -0.03em;
    }

    .hop-nodes {
      display: flex;
      gap: 6px;
    }

    .hop-segment {
      flex: 1;
      height: 6px;
      border-radius: 3px;
      background: var(--deck-inset);
      border: 1px solid var(--deck-edge);
      transition: opacity 140ms var(--ease-out), background-color 140ms var(--ease-out);
    }

    .hop-segment.used {
      background: var(--sig-omega);
      border-color: rgba(79, 209, 197, 0.5);
    }

    .hop-segment.capped {
      background: var(--sig-warn);
      border-color: rgba(245, 158, 11, 0.6);
    }

    .bridge-controls {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }

    button {
      font-family: var(--font-sans);
      font-size: 12px;
      font-weight: 500;
      color: var(--ink-primary);
      background: var(--deck-raised);
      border: 1px solid var(--deck-edge-strong);
      border-radius: 6px;
      padding: 6px 10px;
      min-height: 32px;
      cursor: pointer;
      transition: transform 120ms var(--ease-out), background-color 120ms var(--ease-out), border-color 120ms var(--ease-out);
    }

    button.mini-btn {
      min-height: 26px;
      padding: 2px 8px;
      font-size: 11px;
      font-family: var(--font-mono);
    }

    button.rescue-btn {
      border-color: rgba(251, 113, 133, 0.5);
      background: rgba(251, 113, 133, 0.18);
      color: #ffe4e6;
    }

    button:hover:not(:disabled) {
      background: #1d2430;
      border-color: rgba(255, 255, 255, 0.24);
    }

    button:active:not(:disabled) {
      transform: scale(0.97);
    }

    button:focus-visible, input:focus-visible, textarea:focus-visible {
      outline: 2px solid var(--deck-focus);
      outline-offset: 1px;
    }

    button:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    button.active-toggle {
      border-color: rgba(245, 158, 11, 0.55);
      background: var(--sig-warn-soft);
      color: var(--sig-warn);
    }

    button.primary {
      background: #193838;
      border-color: rgba(79, 209, 197, 0.45);
      color: #c8f7f2;
    }

    button.primary:hover:not(:disabled) {
      background: #204646;
    }

    button.end-session-btn {
      color: var(--ink-secondary);
      background: transparent;
      border-color: var(--deck-edge);
    }

    button.end-session-btn:hover:not(:disabled) {
      color: #fecdd3;
      background: var(--sig-conflict-soft);
      border-color: rgba(251, 113, 133, 0.42);
    }

    button.danger {
      background: rgba(251, 113, 133, 0.16);
      border-color: rgba(251, 113, 133, 0.48);
      color: #ffe4e6;
    }

    button.danger:hover:not(:disabled) {
      background: rgba(251, 113, 133, 0.26);
      border-color: rgba(251, 113, 133, 0.68);
    }

    /* Main Workspace Columns */
    .workspace-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr);
      gap: 12px;
      min-height: 0;
    }

    .panel {
      background: var(--deck-panel);
      border: 1px solid var(--deck-edge);
      border-radius: 10px;
      display: flex;
      flex-direction: column;
      min-height: 0;
      overflow: hidden;
    }

    .panel-header {
      padding: 10px 16px;
      border-bottom: 1px solid var(--deck-edge);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }

    .panel-title {
      font-family: var(--font-mono);
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--ink-secondary);
    }

    .feed-scroll {
      flex: 1;
      overflow-y: auto;
      padding: 12px 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .msg-row {
      background: var(--deck-raised);
      border: 1px solid var(--deck-edge);
      border-radius: 6px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .msg-row.from-claude { border-left: 2px solid var(--sig-alpha); }
    .msg-row.from-gemini { border-left: 2px solid var(--sig-omega); }
    .msg-row.from-user { border-left: 2px solid #eef2f6; }
    .msg-row.from-system { border-left: 2px solid var(--sig-warn); background: rgba(245, 158, 11, 0.05); }

    .msg-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--ink-tertiary);
      flex-wrap: wrap;
    }

    .msg-route {
      display: flex;
      align-items: center;
      gap: 6px;
      color: var(--ink-secondary);
      font-weight: 500;
    }

    .msg-summary {
      font-weight: 600;
      font-size: 13px;
      color: var(--ink-primary);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      text-wrap: pretty;
    }

    .msg-body {
      font-family: var(--font-mono);
      font-size: 12px;
      line-height: 1.5;
      color: var(--ink-secondary);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: break-word;
      margin: 0;
    }

    /* Inline Syntax Highlighting Tokens (Feed, Blackboard & Live Composer) */
    .tok-cmd {
      font-family: var(--font-mono);
      font-weight: 700;
      color: var(--tok-cmd);
      background: var(--tok-cmd-bg);
      border-radius: 4px;
      padding: 0 3px;
    }

    .tok-err {
      font-family: var(--font-mono);
      font-weight: 700;
      color: var(--tok-err);
      background: var(--tok-err-bg);
      text-decoration: underline wavy var(--tok-err);
      border-radius: 4px;
      padding: 0 3px;
    }

    .tok-target-claude {
      font-family: var(--font-mono);
      font-weight: 600;
      color: var(--sig-alpha);
      background: var(--sig-alpha-soft);
      border-radius: 4px;
      padding: 0 3px;
    }

    .tok-target-gemini {
      font-family: var(--font-mono);
      font-weight: 600;
      color: var(--sig-omega);
      background: var(--sig-omega-soft);
      border-radius: 4px;
      padding: 0 3px;
    }

    .tok-target-both {
      font-family: var(--font-mono);
      font-weight: 600;
      color: var(--tok-target-both);
      background: var(--tok-target-both-bg);
      border-radius: 4px;
      padding: 0 3px;
    }

    .tok-arg {
      font-family: var(--font-mono);
      color: var(--tok-arg);
    }

    .tok-path {
      font-family: var(--font-mono);
      color: var(--tok-path);
      background: var(--tok-path-bg);
      border-radius: 3px;
    }

    .tok-code {
      font-family: var(--font-mono);
      font-size: 0.94em;
      color: #e2e8f0;
      background: var(--tok-code-bg);
      border: 1px solid var(--deck-edge);
      border-radius: 4px;
      padding: 0 4px;
    }

    .right-stack {
      display: grid;
      grid-template-rows: 1fr 1fr;
      gap: 12px;
      min-height: 0;
    }

    .radar-list, .board-list {
      flex: 1;
      overflow-y: auto;
      padding: 10px 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .radar-item, .board-item {
      padding: 8px 10px;
      border-radius: 6px;
      background: var(--deck-raised);
      border: 1px solid var(--deck-edge);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .radar-item.conflict {
      border-color: rgba(251, 113, 133, 0.45);
      background: var(--sig-conflict-soft);
    }

    .radar-row-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-family: var(--font-mono);
      font-size: 12px;
      flex-wrap: wrap;
    }

    .empty-state {
      color: var(--ink-muted);
      font-family: var(--font-mono);
      font-size: 12px;
      padding: 18px 8px;
      text-align: center;
    }

    /* Pending Prompt Queue Strip */
    .queue-strip {
      background: var(--deck-panel);
      border: 1px solid rgba(245, 158, 11, 0.28);
      border-radius: 10px;
      padding: 8px 14px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .queue-strip[hidden] { display: none; }

    .queue-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--sig-warn);
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }

    .queue-items {
      display: flex;
      flex-direction: column;
      gap: 6px;
      max-height: 132px;
      overflow-y: auto;
    }

    .queue-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 6px 10px;
      border-radius: 6px;
      background: var(--deck-raised);
      border: 1px solid var(--deck-edge);
      font-family: var(--font-mono);
      font-size: 12px;
    }

    .queue-row-text {
      min-width: 0;
      flex: 1;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      color: var(--ink-primary);
    }

    /* Command & Playbook Dock with Live Highlighted Multi-Line Composer */
    .command-dock {
      background: var(--deck-panel);
      border: 1px solid var(--deck-edge);
      border-radius: 10px;
      padding: 10px 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .playbook-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    .target-group, .playbook-group {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }

    .target-btn[aria-pressed="true"] {
      background: #1f2937;
      border-color: var(--sig-omega);
      color: #ffffff;
    }

    .cmd-palette {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      padding: 4px 8px;
      border-radius: 6px;
      background: var(--deck-inset);
      border: 1px solid var(--deck-edge);
      font-family: var(--font-mono);
      font-size: 11px;
    }

    .cmd-palette[hidden] { display: none; }

    .cmd-suggest-chip {
      min-height: 24px;
      padding: 2px 8px;
      font-family: var(--font-mono);
      font-size: 11px;
      border-radius: 4px;
      background: var(--deck-raised);
      border: 1px solid var(--deck-edge-strong);
      color: var(--tok-cmd);
    }

    .cmd-suggest-chip.active {
      border-color: var(--sig-omega);
      background: var(--tok-cmd-bg);
    }

    .dispatch-form {
      display: flex;
      align-items: flex-end;
      gap: 8px;
    }

    /* Live Syntax-Highlighted Multi-Line Wrapping Textarea Overlay */
    .composer-stack {
      position: relative;
      flex: 1;
      min-width: 0;
      background: var(--deck-inset);
      border: 1px solid var(--deck-edge-strong);
      border-radius: 6px;
      transition: border-color 120ms var(--ease-out);
    }

    .composer-stack:focus-within {
      border-color: var(--sig-omega);
      box-shadow: 0 0 0 2px var(--deck-focus);
    }

    .composer-highlight,
    .dispatch-input {
      font-family: var(--font-mono);
      font-size: 13px;
      line-height: 1.5;
      letter-spacing: 0;
      padding: 9px 12px;
      margin: 0;
      width: 100%;
      min-height: 40px;
      max-height: 152px;
      white-space: pre-wrap;
      overflow-wrap: break-word;
      word-break: break-word;
      tab-size: 2;
    }

    .composer-highlight {
      position: absolute;
      inset: 0;
      pointer-events: none;
      overflow-y: auto;
      color: var(--ink-primary);
    }

    /* Zero horizontal padding inside mirrored composer tokens so caret stays 1:1 aligned! */
    .composer-highlight span {
      padding: 0;
    }

    .dispatch-input {
      position: relative;
      display: block;
      background: transparent;
      border: 0;
      color: transparent;
      caret-color: var(--sig-omega);
      resize: none;
      overflow-y: auto;
      outline: none !important;
    }

    .dispatch-input::placeholder {
      color: var(--ink-muted);
    }

    .dispatch-input::selection {
      background: rgba(79, 209, 197, 0.28);
      color: transparent;
    }

    .composer-hint-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--ink-muted);
      flex-wrap: wrap;
    }

    .toast {
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--sig-omega);
    }

    .toast.warn {
      color: var(--sig-warn);
    }

    .toast.error {
      color: var(--sig-conflict);
    }

    /* Calm Session Ended Banner */
    .ended-banner {
      background: var(--deck-panel);
      border: 1px solid var(--deck-edge-strong);
      border-radius: 10px;
      padding: 12px 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }

    .ended-banner[hidden] { display: none; }

    .ended-banner-title {
      font-weight: 600;
      font-size: 14px;
      color: var(--ink-primary);
      letter-spacing: -0.01em;
    }

    .ended-banner-copy {
      font-size: 13px;
      color: var(--ink-secondary);
      text-wrap: pretty;
    }

    .command-dock.is-ended {
      opacity: 0.56;
    }

    .dispatch-input:disabled {
      cursor: not-allowed;
    }

    /* Accessible Native <dialog> Modals (End Session, Baton Confirm, Help) */
    dialog.modal-dialog {
      padding: 0;
      margin: auto;
      width: min(480px, calc(100vw - 32px));
      max-height: calc(100vh - 32px);
      background: var(--deck-overlay);
      color: var(--ink-primary);
      border: 1px solid var(--deck-edge-strong);
      border-radius: 12px;
      overflow: hidden;
      animation: dialog-in 160ms var(--ease-out);
    }

    dialog.modal-dialog.modal-dialog-wide {
      width: min(640px, calc(100vw - 32px));
    }

    dialog.modal-dialog::backdrop {
      background: rgba(7, 9, 12, 0.78);
      backdrop-filter: blur(4px);
    }

    @keyframes dialog-in {
      from { opacity: 0; transform: scale(0.97); }
      to { opacity: 1; transform: scale(1); }
    }

    @media (prefers-reduced-motion: reduce) {
      dialog.modal-dialog { animation: none; }
    }

    .modal-body {
      padding: 20px 22px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      max-height: calc(100vh - 32px);
      overflow-y: auto;
    }

    .modal-title {
      margin: 0;
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.01em;
      color: var(--ink-primary);
      text-wrap: balance;
    }

    .modal-desc {
      margin: 0;
      font-size: 13px;
      line-height: 1.5;
      color: var(--ink-secondary);
      text-wrap: pretty;
    }

    .dialog-blockers {
      margin: 0;
      padding: 10px 12px 10px 26px;
      border-radius: 8px;
      background: var(--sig-warn-soft);
      border: 1px solid rgba(245, 158, 11, 0.32);
      color: #fde68a;
      font-family: var(--font-mono);
      font-size: 12px;
      line-height: 1.55;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .dialog-blockers[hidden] { display: none; }

    .modal-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 4px;
    }

    .help-cmd-list {
      margin: 0;
      padding: 0;
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .help-cmd-row {
      display: grid;
      grid-template-columns: minmax(140px, 190px) 1fr;
      gap: 10px;
      align-items: baseline;
      padding: 6px 8px;
      border-radius: 6px;
      background: var(--deck-panel);
      border: 1px solid var(--deck-edge);
      font-size: 12px;
    }

    .help-cmd-name {
      font-family: var(--font-mono);
      font-weight: 600;
      color: var(--tok-cmd);
      overflow-wrap: anywhere;
    }

    .help-cmd-desc {
      color: var(--ink-secondary);
    }

    .auth-error {
      margin: 0;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--sig-conflict);
    }

    .auth-error[hidden] { display: none; }

    .board-details summary, .expand-msg-btn {
      cursor: pointer;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--sig-omega);
      user-select: none;
      margin-top: 2px;
    }

    /* 401 Signed-Out Lock Modal */
    .auth-overlay {
      position: fixed;
      inset: 0;
      z-index: 50;
      background: rgba(7, 9, 12, 0.84);
      backdrop-filter: blur(6px);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }

    .auth-overlay[hidden] { display: none; }

    .auth-card {
      width: 100%;
      max-width: 520px;
      background: var(--deck-overlay);
      border: 1px solid var(--deck-edge-strong);
      border-radius: 12px;
      padding: 20px 22px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .auth-input {
      flex: 1;
      background: var(--deck-inset);
      border: 1px solid var(--deck-edge-strong);
      border-radius: 6px;
      color: var(--ink-primary);
      font-family: var(--font-mono);
      font-size: 12px;
      padding: 8px 10px;
      min-height: 38px;
    }

    @media (max-width: 1024px) {
      .shell {
        height: auto;
        min-height: 100vh;
      }
      .workspace-grid {
        grid-template-columns: minmax(0, 1fr);
      }
      .right-stack {
        grid-template-rows: auto auto;
      }
      .feed-scroll, .radar-list, .board-list {
        max-height: 360px;
      }
    }

    @media (max-width: 600px) {
      .shell {
        padding: 8px 10px;
      }
      .topbar {
        flex-wrap: wrap;
        gap: 8px;
      }
      .brand-group {
        flex-wrap: wrap;
      }
      .workspace-meta {
        flex-wrap: wrap;
        white-space: normal;
        word-break: break-all;
      }
      .dispatch-form {
        flex-direction: column;
        align-items: stretch;
      }
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="brand-group">
        <span class="brand-mark">DEV-SQUAD // FLIGHT DECK</span>
        <div class="workspace-meta">
          <span id="workspace-path"></span>
          <span>·</span>
          <span id="git-branch" class="mono"></span>
          <span>·</span>
          <span id="lineup-pill" class="pill"></span>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span id="radar-alert-pill" class="pill"></span>
        <span id="sse-status" class="pill live"><span class="dot pulse"></span>SSE LIVE</span>
        <button type="button" id="btn-end-session" class="mini-btn end-session-btn" title="End this dev-squad session">End session</button>
      </div>
    </header>

    <section class="relay-strip" aria-label="Agent Slots and Auto-Relay Circuit">
      <div class="agent-card alpha" id="card-claude"></div>

      <div class="relay-bridge">
        <div>
          <div class="hop-header">
            <span class="hop-label">Auto-Relay Circuit</span>
            <span class="hop-hero tabular" id="hop-counter">0 / 4</span>
          </div>
          <div class="hop-nodes" id="hop-segments" style="margin-top:8px;"></div>
          <div id="relay-note" class="mono" style="font-size:11px;color:var(--ink-tertiary);margin-top:6px;"></div>
        </div>
        <div class="bridge-controls">
          <button type="button" id="btn-toggle-relay">Pause Relay</button>
          <button type="button" id="btn-reset-hops">Reset Hops</button>
          <button type="button" id="btn-quota-shield" title="Prevent non-review chatter from waking Claude">Quota Shield</button>
        </div>
      </div>

      <div class="agent-card omega" id="card-gemini"></div>
    </section>

    <main class="workspace-grid">
      <section class="panel" aria-label="Live Peer Packet Stream">
        <div class="panel-header">
          <span class="panel-title">Peer &amp; Operator Packet Stream</span>
          <span id="feed-count" class="mono tabular" style="font-size:11px;color:var(--ink-tertiary);">0 packets</span>
        </div>
        <div class="feed-scroll" id="feed-container"></div>
      </section>

      <div class="right-stack">
        <section class="panel" aria-label="Live Git Collision Radar">
          <div class="panel-header">
            <span class="panel-title">Git Territory &amp; Collision Radar</span>
            <button type="button" id="btn-refresh-radar" class="mini-btn">Scan Now</button>
          </div>
          <div class="radar-list" id="radar-container"></div>
        </section>

        <section class="panel" aria-label="Shared Squad Blackboard">
          <div class="panel-header">
            <span class="panel-title">Shared Squad Blackboard</span>
            <span id="board-count" class="mono tabular" style="font-size:11px;color:var(--ink-tertiary);">0 items</span>
          </div>
          <div class="board-list" id="board-container"></div>
        </section>
      </div>
    </main>

    <section class="queue-strip" id="queue-strip" aria-label="Queued Prompts" hidden>
      <div class="queue-head">
        <span id="queue-title">Pending Prompt Queue (0)</span>
        <span style="color:var(--ink-tertiary);text-transform:none;">Auto-delivers when target slot turns idle</span>
      </div>
      <div class="queue-items" id="queue-container"></div>
    </section>

    <section class="ended-banner" id="ended-banner" role="status" aria-live="polite" hidden>
      <div>
        <div class="ended-banner-title">Session ended</div>
        <div class="ended-banner-copy">
          The broker, web dashboard, and tmux session have stopped. Run <code class="tok-code">dev-squad</code> in your terminal to start a new session.
        </div>
      </div>
      <span class="pill ended">READ-ONLY ARCHIVE</span>
    </section>

    <footer class="command-dock" id="command-dock">
      <div class="playbook-bar">
        <div class="target-group" role="group" aria-label="Dispatch Target">
          <button type="button" class="target-btn" data-target="both" aria-pressed="true">@both</button>
          <button type="button" class="target-btn" data-target="claude" aria-pressed="false" id="target-btn-claude">@claude</button>
          <button type="button" class="target-btn" data-target="gemini" aria-pressed="false" id="target-btn-gemini">@gemini</button>
        </div>
        <div class="playbook-group">
          <button type="button" data-playbook="split" title="Parallel Core + Surface split using input text">/split</button>
          <button type="button" data-playbook="duel" title="2-round adversarial architectural/bug duel">/duel</button>
          <button type="button" data-playbook="review" title="Strict read-only git diff review">/review</button>
          <button type="button" data-playbook="baton" title="Quota Rescue: pass full claims &amp; git state to surviving agent">/baton</button>
          <span id="toast-msg" class="toast" aria-live="polite"></span>
        </div>
      </div>

      <div class="cmd-palette" id="cmd-palette" hidden></div>

      <form class="dispatch-form" id="dispatch-form">
        <div class="composer-stack">
          <div class="composer-highlight" id="composer-highlight" aria-hidden="true"></div>
          <textarea
            id="prompt-input"
            class="dispatch-input"
            rows="1"
            placeholder="Dispatch prompt or type /command (@claude, @gemini, Shift+Enter newline, Tab autocomplete, Ctrl+Backspace delete word)..."
            autocomplete="off"
            spellcheck="false"
          ></textarea>
        </div>
        <button type="submit" id="btn-dispatch" class="primary" style="min-height:40px;padding:0 18px;">Dispatch ↵</button>
      </form>

      <div class="composer-hint-row">
        <span><span class="tok-cmd">/command</span> Tab completes · <span class="tok-target-claude">@claude</span> <span class="tok-target-gemini">@gemini</span> inline route · Shift+Enter wrap · Ctrl+Backspace word delete</span>
        <span id="composer-mode-badge" class="tabular">ROUTE → @BOTH</span>
      </div>
    </footer>
  </div>

  <div class="auth-overlay" id="auth-overlay" role="dialog" aria-modal="true" aria-labelledby="auth-title" hidden>
    <div class="auth-card">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <span class="pill conflict">401 · SESSION SIGNED OUT</span>
        <span class="mono" style="font-size:11px;color:var(--ink-tertiary);">Local Multi-User Guard</span>
      </div>
      <h2 id="auth-title" style="margin:0;font-size:18px;letter-spacing:-0.01em;">Flight Deck Sign-In Required</h2>
      <p style="margin:0;font-size:13px;color:var(--ink-secondary);line-height:1.5;">
        Your browser session cookie is missing or expired. Generate a fresh 5-minute single-use login link by running
        <span class="tok-cmd">dev-squad web</span> in your terminal or typing <span class="tok-cmd">/web</span> in the Squad Cockpit pane.
      </p>
      <form id="auth-unlock-form" style="display:flex;gap:8px;flex-wrap:wrap;">
        <input
          type="text"
          id="auth-ticket-input"
          class="auth-input"
          placeholder="Paste /login?ticket=... URL or ticket token here..."
          autocomplete="off"
        />
        <button type="submit" class="primary">Sign In ↵</button>
      </form>
      <p id="auth-unlock-error" class="auth-error" hidden></p>
    </div>
  </div>

  <dialog id="confirm-dialog" class="modal-dialog" aria-labelledby="confirm-dialog-title" aria-describedby="confirm-dialog-desc">
    <div class="modal-body">
      <h2 id="confirm-dialog-title" class="modal-title">End session?</h2>
      <p id="confirm-dialog-desc" class="modal-desc"></p>
      <ul id="confirm-dialog-blockers" class="dialog-blockers" hidden></ul>
      <div class="modal-actions">
        <button type="button" id="btn-confirm-cancel" autofocus>Cancel</button>
        <button type="button" id="btn-confirm-ok" class="danger">End session</button>
      </div>
    </div>
  </dialog>

  <dialog id="help-dialog" class="modal-dialog modal-dialog-wide" aria-labelledby="help-dialog-title">
    <div class="modal-body">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <h2 id="help-dialog-title" class="modal-title">Flight Deck Command Reference</h2>
        <button type="button" id="btn-help-close" class="mini-btn" autofocus>Close</button>
      </div>
      <p class="modal-desc">Tab completes /commands or cycles @target when empty · Shift+Enter adds a newline · Ctrl+Backspace deletes a word.</p>
      <ul id="help-cmd-list" class="help-cmd-list"></ul>
    </div>
  </dialog>

  <script>
    const COMMAND_SPECS = ${commandsJson};
    let snapshot = ${bootstrapJson};
    let selectedTarget = 'both';
    let lastBoardSig = '';
    let lastFeedSig = '';
    let lastQueueSig = '';
    let lastRadarSig = '';
    const lastAgentSigs = { claude: '', gemini: '' };
    const expandedBoardIds = new Set();
    const expandedMsgIds = new Set();
    const promptHistory = [];
    let historyCursor = -1;
    let tabCycleIndex = 0;
    let lastTabPrefix = '';
    let sessionEnded = false;
    let endInFlight = false;
    let toastTimer = null;

    // Scrub single-use ticket query param if still visible in URL bar
    if (window.location.search.includes('ticket=')) {
      const cleanUrl = window.location.pathname + window.location.hash;
      window.history.replaceState(null, '', cleanUrl);
    }

    const el = (id) => document.getElementById(id);
    const esc = (s) => String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

    const CMD_MAP = new Map();
    for (const spec of COMMAND_SPECS) {
      CMD_MAP.set(spec.name.toLowerCase(), spec);
      for (const alias of (spec.aliases || [])) {
        CMD_MAP.set(alias.toLowerCase(), spec);
      }
    }

    function findCommandSpec(name) {
      return CMD_MAP.get(String(name || '').toLowerCase());
    }

    const TARGET_RE = /^@(both|all|claude|alpha|gemini|agy|omega)$/i;
    const TARGET_COMMANDS = new Set(['review', 'baton']);
    const FILE_NAME_RE = /^[\\w.@-]*\\w\\.(?:[cm]?[jt]sx?|json|md|py|go|rs|rb|java|css|html|sh|ya?ml|toml|sql|txt)$/i;
    const TOP_FOLDERS_RE = /^(?:src|lib|tests?|scripts?|docs?|apps?|packages|dist|bin|public)$/;

    function looksLikePathClient(word) {
      const bare = word.replace(/^[\`'"(]+|[\`'"),.;:!?]+$/g, '').replace(/:\\d+(?::\\d+)?$/, '');
      if (!bare.includes('/')) return FILE_NAME_RE.test(bare);
      if (!/^[\\w.@~*[\\]/-]+$/.test(bare)) return false;
      const parts = bare.split('/');
      return (
        /^(?:~|\\.{1,2})?\\//.test(bare) ||
        FILE_NAME_RE.test(parts[parts.length - 1] || '') ||
        TOP_FOLDERS_RE.test(parts[0] || '') ||
        (parts.length > 2 && !parts.every((p) => /^\\d*$/.test(p)))
      );
    }

    // Client-side mirror of src/shared/commands.ts tokenizeInput (joined token texts === raw)
    function tokenizeInputClient(raw) {
      if (!raw) return [];
      const parts = raw.match(/\\s+|\\S+/g) || [];
      const tokens = [];
      let nonWsIndex = 0;
      let commandSpec = null;

      for (const part of parts) {
        const restKind = commandSpec ? 'arg' : 'text';
        if (/^\\s+$/.test(part)) {
          tokens.push({ text: part, kind: restKind });
          continue;
        }
        if (nonWsIndex === 0 && part.startsWith('/') && !part.slice(1).includes('/')) {
          commandSpec = part.length > 1 ? findCommandSpec(part.slice(1)) : null;
          const typing = raw.trimStart() === part && getMatchingCommands(part.slice(1)).length > 0;
          tokens.push({ text: part, kind: (commandSpec || typing) ? 'command' : 'unknown-command' });
          nonWsIndex++;
          continue;
        }
        if (
          TARGET_RE.test(part) &&
          (nonWsIndex === 0 || (nonWsIndex === 1 && commandSpec && TARGET_COMMANDS.has(commandSpec.name)))
        ) {
          tokens.push({ text: part, kind: 'target' });
          nonWsIndex++;
          continue;
        }
        tokens.push({ text: part, kind: looksLikePathClient(part) ? 'path' : restKind });
        nonWsIndex++;
      }
      return tokens;
    }

    function targetTokenClass(tagText) {
      const lower = tagText.toLowerCase();
      if (lower === '@claude' || lower === '@alpha') return 'tok-target-claude';
      if (lower === '@gemini' || lower === '@agy' || lower === '@omega') return 'tok-target-gemini';
      return 'tok-target-both';
    }

    function renderTokensHtml(raw, forComposer) {
      const tokens = tokenizeInputClient(raw);
      let html = '';
      for (const t of tokens) {
        const safe = esc(t.text);
        if (t.kind === 'command') html += '<span class="tok-cmd">' + safe + '</span>';
        else if (t.kind === 'unknown-command') html += '<span class="tok-err">' + safe + '</span>';
        else if (t.kind === 'target') html += '<span class="' + targetTokenClass(t.text) + '">' + safe + '</span>';
        else if (t.kind === 'arg') html += '<span class="tok-arg">' + safe + '</span>';
        else if (t.kind === 'path') html += '<span class="tok-path">' + safe + '</span>';
        else html += safe;
      }
      if (forComposer && raw.endsWith('\\n')) {
        html += ' ';
      }
      return html;
    }

    // Format rich text in Packet Stream & Blackboard (commands, @targets, inline code, paths)
    function formatRichDisplayHtml(text) {
      const raw = String(text ?? '');
      if (!raw) return '';
      const segments = raw.split(/(\`[^\`\\n]+\`)/g);
      return segments.map((seg) => {
        if (seg.startsWith('\`') && seg.endsWith('\`') && seg.length >= 2) {
          return '<code class="tok-code">' + esc(seg.slice(1, -1)) + '</code>';
        }
        // Highlight inline /commands, @targets, and file paths line-by-line
        return seg.split('\\n').map((line) => {
          const words = line.match(/\\s+|\\S+/g) || [];
          return words.map((w, idx) => {
            if (/^\\s+$/.test(w)) return esc(w);
            const stripped = w.replace(/^[("']+|[.,;:!?)"']+$/g, '');
            const lead = w.slice(0, w.indexOf(stripped));
            const trail = w.slice(lead.length + stripped.length);
            if (stripped.startsWith('/') && stripped.length > 1 && findCommandSpec(stripped.slice(1))) {
              return esc(lead) + '<span class="tok-cmd">' + esc(stripped) + '</span>' + esc(trail);
            }
            if (TARGET_RE.test(stripped)) {
              return esc(lead) + '<span class="' + targetTokenClass(stripped) + '">' + esc(stripped) + '</span>' + esc(trail);
            }
            if (looksLikePathClient(stripped)) {
              return esc(lead) + '<span class="tok-path">' + esc(stripped) + '</span>' + esc(trail);
            }
            void idx;
            return esc(w);
          }).join('');
        }).join('\\n');
      }).join('');
    }

    function actorName(slotOrRole) {
      if (slotOrRole === 'claude' || slotOrRole === 'gemini') {
        const p = snapshot.agents && snapshot.agents[slotOrRole] && snapshot.agents[slotOrRole].profile;
        return (p && p.displayName) || slotOrRole;
      }
      return String(slotOrRole || '');
    }

    function setSignedOutState(locked) {
      if (sessionEnded && locked) return;
      const overlay = el('auth-overlay');
      overlay.hidden = !locked;
      if (locked) {
        const badge = el('sse-status');
        badge.className = 'pill conflict';
        badge.textContent = 'LOCKED (401)';
      }
    }

    function selectTargetButton(nextTarget) {
      selectedTarget = nextTarget;
      document.querySelectorAll('.target-btn').forEach((b) => {
        b.setAttribute('aria-pressed', b.getAttribute('data-target') === nextTarget ? 'true' : 'false');
      });
      syncComposerOverlay();
    }

    function parseInlineTarget(raw, fallback) {
      const m = raw.trim().match(/^@(both|all|claude|alpha|gemini|agy|omega)\\b\\s*([\\s\\S]*)$/i);
      if (!m) return { target: fallback, prompt: raw.trim(), overridden: false };
      const tag = m[1].toLowerCase();
      const rest = (m[2] || '').trim();
      let target = fallback;
      if (tag === 'both' || tag === 'all') target = 'both';
      else if (tag === 'claude' || tag === 'alpha') target = 'claude';
      else if (tag === 'gemini' || tag === 'agy' || tag === 'omega') target = 'gemini';
      return { target, prompt: rest, overridden: true };
    }

    let activeConfirmCancel = null;
    function closeConfirmDialog() {
      if (activeConfirmCancel) {
        activeConfirmCancel();
      } else {
        const dialog = el('confirm-dialog');
        if (dialog && dialog.open) dialog.close();
      }
    }

    function openConfirmDialog(opts) {
      const dialog = el('confirm-dialog');
      const titleEl = el('confirm-dialog-title');
      const descEl = el('confirm-dialog-desc');
      const listEl = el('confirm-dialog-blockers');
      const cancelBtn = el('btn-confirm-cancel');
      const okBtn = el('btn-confirm-ok');

      closeConfirmDialog();

      titleEl.textContent = opts.title || 'Confirm action';
      descEl.textContent = opts.description || '';
      listEl.replaceChildren();
      const items = Array.isArray(opts.blockers) ? opts.blockers.filter(Boolean) : [];
      if (items.length > 0) {
        for (const item of items) {
          const li = document.createElement('li');
          li.textContent = String(item);
          listEl.appendChild(li);
        }
        listEl.hidden = false;
      } else {
        listEl.hidden = true;
      }

      okBtn.textContent = opts.confirmLabel || 'Confirm';
      okBtn.className = opts.destructive === false ? 'primary' : 'danger';
      okBtn.disabled = false;
      cancelBtn.disabled = false;

      return new Promise((resolve) => {
        let settled = false;
        const finish = (accepted) => {
          if (settled) return;
          settled = true;
          if (activeConfirmCancel === cancelPending) activeConfirmCancel = null;
          dialog.removeEventListener('cancel', onCancel);
          dialog.removeEventListener('click', onBackdrop);
          cancelBtn.removeEventListener('click', onCancelClick);
          okBtn.removeEventListener('click', onOkClick);
          if (dialog.open) dialog.close();
          resolve(accepted);
        };
        const cancelPending = () => finish(false);
        activeConfirmCancel = cancelPending;

        const onCancel = (ev) => {
          ev.preventDefault();
          finish(false);
        };
        const onCancelClick = () => finish(false);
        const onOkClick = () => finish(true);
        const onBackdrop = (ev) => {
          if (ev.target === dialog) finish(false);
        };

        dialog.addEventListener('cancel', onCancel);
        dialog.addEventListener('click', onBackdrop);
        cancelBtn.addEventListener('click', onCancelClick);
        okBtn.addEventListener('click', onOkClick);

        if (typeof dialog.showModal === 'function') {
          dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
        cancelBtn.focus();
      });
    }

    function openHelpDialog() {
      const dialog = el('help-dialog');
      const listEl = el('help-cmd-list');
      listEl.replaceChildren();
      for (const spec of COMMAND_SPECS) {
        const li = document.createElement('li');
        li.className = 'help-cmd-row';

        const nameSpan = document.createElement('span');
        nameSpan.className = 'help-cmd-name';
        const isWeb = (spec.surfaces || []).includes('web');
        nameSpan.textContent = '/' + spec.name + (spec.args ? ' ' + spec.args : '');

        const descSpan = document.createElement('span');
        descSpan.className = 'help-cmd-desc';
        const aliasPart = (spec.aliases || []).length > 0
          ? ' (aliases: ' + spec.aliases.map((a) => '/' + a).join(', ') + ')'
          : '';
        descSpan.textContent = spec.description + aliasPart + (isWeb ? '' : ' [terminal only]');

        li.appendChild(nameSpan);
        li.appendChild(descSpan);
        listEl.appendChild(li);
      }
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
      }
      el('btn-help-close').focus();
    }

    function confirmBatonAction() {
      return openConfirmDialog({
        title: 'Pass the baton?',
        description: 'Transfers all claimed file scopes to the surviving agent and activates Quota-Shield if retiring Claude.',
        confirmLabel: 'Pass baton',
        destructive: false,
      });
    }

    function collectVisibleBlockers() {
      const blockers = [];
      for (const id of ['claude', 'gemini']) {
        const agent = snapshot.agents && snapshot.agents[id];
        if (!agent) continue;
        const name = (agent.profile && agent.profile.displayName) || id;
        if (agent.status === 'busy') blockers.push(name + ' is working');
        if (agent.status === 'waiting') blockers.push(name + ' is waiting for your answer');
      }
      const queued = (snapshot.queuedPrompts || []).length;
      if (queued > 0) {
        blockers.push(queued === 1 ? '1 prompt is queued' : (queued + ' prompts are queued'));
      }
      return blockers;
    }

    function enterSessionEndedState() {
      if (sessionEnded) return;
      sessionEnded = true;
      endInFlight = false;

      if (es) {
        try { es.close(); } catch {}
        es = null;
      }

      closeConfirmDialog();
      const authOverlay = el('auth-overlay');
      if (authOverlay) authOverlay.hidden = true;

      const badge = el('sse-status');
      badge.className = 'pill ended';
      badge.textContent = 'SESSION ENDED';

      el('ended-banner').hidden = false;
      el('command-dock').classList.add('is-ended');
      el('cmd-palette').hidden = true;

      const input = el('prompt-input');
      input.value = '';
      input.disabled = true;
      input.placeholder = 'Session ended — run dev-squad in your terminal to start a new session.';
      el('composer-highlight').textContent = '';
      el('composer-mode-badge').textContent = 'SESSION ENDED';
      el('composer-mode-badge').style.color = 'var(--ink-muted)';

      for (const id of [
        'btn-end-session',
        'btn-dispatch',
        'btn-toggle-relay',
        'btn-reset-hops',
        'btn-quota-shield',
        'btn-refresh-radar',
      ]) {
        const node = el(id);
        if (node) node.disabled = true;
      }
      document.querySelectorAll('.target-btn, [data-playbook]').forEach((btn) => {
        btn.disabled = true;
      });

      lastAgentSigs.claude = '';
      lastAgentSigs.gemini = '';
      lastQueueSig = '';
      renderAgentCard('claude', 'card-claude', 'alpha');
      renderAgentCard('gemini', 'card-gemini', 'omega');
      renderQueueStrip();
      showToast('Session ended.');
    }

    async function requestSessionEnd(opts) {
      if (sessionEnded || endInFlight) return true;
      const forceConfirm = Boolean(opts && opts.forceConfirm);
      const fromButton = Boolean(opts && opts.fromButton);

      try {
        if (fromButton) {
          const previewBlockers = collectVisibleBlockers();
          const confirmed = await openConfirmDialog({
            title: previewBlockers.length > 0 ? 'End active session?' : 'End session?',
            description: previewBlockers.length > 0
              ? 'Work is still in progress. Ending now will stop the broker, web dashboard, and tmux session.'
              : 'Stops the broker, web dashboard, and tmux session for this workspace. Uncommitted git edits stay untouched.',
            blockers: previewBlockers,
            confirmLabel: 'End session',
            destructive: true,
          });
          if (!confirmed) return true;
          endInFlight = true;
          const res = await apiPost('/session/end', { confirm: true });
          if (res && res.ending) {
            enterSessionEndedState();
          }
          return true;
        }

        if (forceConfirm) {
          endInFlight = true;
          const res = await apiPost('/session/end', { confirm: true });
          if (res && res.ending) {
            enterSessionEndedState();
          }
          return true;
        }

        endInFlight = true;
        const probe = await apiPost('/session/end', { confirm: false });
        endInFlight = false;

        if (probe && probe.ending) {
          enterSessionEndedState();
          return true;
        }

        const blockers = Array.isArray(probe && probe.blockers) ? probe.blockers : [];
        const confirmed = await openConfirmDialog({
          title: 'End active session?',
          description: 'Work is still in progress. Ending now will stop the broker, web dashboard, and tmux session.',
          blockers,
          confirmLabel: 'End session',
          destructive: true,
        });
        if (!confirmed) {
          showToast('Exit cancelled.');
          return true;
        }

        endInFlight = true;
        const confirmedRes = await apiPost('/session/end', { confirm: true });
        if (confirmedRes && confirmedRes.ending) {
          enterSessionEndedState();
        }
        return true;
      } catch (err) {
        endInFlight = false;
        if (!sessionEnded) {
          showToast('Error: ' + err.message, 'error');
        }
        return false;
      } finally {
        if (!sessionEnded) endInFlight = false;
      }
    }

    function showToast(text, tone) {
      const node = el('toast-msg');
      node.textContent = text;
      node.className = tone === 'error' ? 'toast error' : tone === 'warn' ? 'toast warn' : 'toast';
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        node.textContent = '';
        node.className = 'toast';
        toastTimer = null;
      }, 4500);
    }

    function statusMeta(status) {
      if (status === 'busy') return { pillClass: 'pill warn', dotPulse: true };
      if (status === 'waiting') return { pillClass: 'pill waiting', dotPulse: true };
      if (status === 'limited') return { pillClass: 'pill conflict', dotPulse: false };
      if (status === 'idle') return { pillClass: 'pill live', dotPulse: false };
      return { pillClass: 'pill', dotPulse: false };
    }

    function renderAgentCard(slot, containerId, accentClass) {
      const a = snapshot.agents[slot];
      const sig = JSON.stringify([a, sessionEnded]);
      if (sig === lastAgentSigs[slot]) return;
      lastAgentSigs[slot] = sig;

      const profile = a.profile || { displayName: slot, roleTitle: '', badge: slot.toUpperCase() };
      const sm = statusMeta(a.status);
      const claims = (a.claimedFiles || []).length > 0
        ? a.claimedFiles.map((f) => '<span class="claim-chip">' + esc(f) + '</span>').join('')
        : '<span class="mono" style="font-size:11px;color:var(--ink-muted);">No claimed scope yet</span>';

      const disAttr = sessionEnded ? ' disabled' : '';
      let actionBtns = '';
      if (a.status === 'limited') {
        const batonArg = slot === 'gemini' ? 'gemini->claude' : '';
        actionBtns += '<button type="button" class="mini-btn rescue-btn" data-rescue-baton="' + esc(batonArg) + '"' + disAttr + '>Pass /baton →</button>';
      }
      if (a.status === 'busy' || a.status === 'waiting' || a.status === 'limited') {
        actionBtns += '<button type="button" class="mini-btn" data-mark-idle="' + esc(slot) + '" title="Reset stuck status to idle"' + disAttr + '>Mark Idle</button>';
      }

      let reasonBanner = '';
      if (a.status === 'limited' || a.status === 'waiting' || a.statusReason) {
        const bannerCls = a.status === 'limited' ? 'limited' : a.status === 'waiting' ? 'waiting' : '';
        const defaultReason =
          a.status === 'limited'
            ? 'Provider limit reached — pass /baton so peer finishes solo'
            : a.status === 'waiting'
              ? 'Interactive dialog open in tmux pane — approve or dismiss in terminal'
              : '';
        const reasonText = a.statusReason || defaultReason;
        if (reasonText) {
          reasonBanner = '<div class="status-reason-banner ' + bannerCls + '"><span>' + esc(reasonText) + '</span></div>';
        }
      }

      const cardNode = el(containerId);
      cardNode.innerHTML =
        '<div class="agent-head">' +
          '<div class="agent-name">' +
            '<span class="slot-badge ' + accentClass + '">' + esc(profile.badge) + '</span>' +
            '<span>' + esc(profile.displayName) + '</span>' +
          '</div>' +
          '<div class="agent-actions">' +
            actionBtns +
            '<span class="' + sm.pillClass + '"><span class="dot' + (sm.dotPulse && !sessionEnded ? ' pulse' : '') + '"></span>' + esc(a.status.toUpperCase()) + '</span>' +
          '</div>' +
        '</div>' +
        '<div class="agent-role">' + esc(profile.roleTitle) + '</div>' +
        reasonBanner +
        '<div class="agent-claims">' + claims + '</div>' +
        (a.lastSummary ? '<div class="mono" style="font-size:11px;color:var(--ink-secondary);margin-top:2px;white-space:pre-wrap;overflow-wrap:anywhere;">Last: ' + formatRichDisplayHtml(a.lastSummary) + '</div>' : '');

      cardNode.querySelectorAll('[data-mark-idle]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (sessionEnded) return;
          const targetSlot = btn.getAttribute('data-mark-idle');
          try {
            await apiPost('/agents/status', { agent: targetSlot, status: 'idle' });
            showToast('Marked ' + actorName(targetSlot) + ' IDLE');
          } catch (err) {
            showToast('Error: ' + err.message, 'error');
          }
        });
      });

      cardNode.querySelectorAll('[data-rescue-baton]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (sessionEnded) return;
          if (!(await confirmBatonAction())) return;
          const batonArg = btn.getAttribute('data-rescue-baton') || '';
          try {
            const out = await apiPost('/playbook', { playbook: 'baton', arg: batonArg });
            showToast(out.summary || 'Baton passed');
          } catch (err) {
            showToast('Error: ' + err.message, 'error');
          }
        });
      });
    }

    function renderQueueStrip() {
      const queue = snapshot.queuedPrompts || [];
      const strip = el('queue-strip');
      if (queue.length === 0) {
        strip.hidden = true;
        lastQueueSig = '';
        return;
      }
      strip.hidden = false;
      el('queue-title').textContent = 'Pending Prompt Queue (' + queue.length + ')';
      const sig = JSON.stringify([queue, snapshot.agents.claude.status, snapshot.agents.gemini.status, sessionEnded]);
      if (sig === lastQueueSig) return;
      lastQueueSig = sig;

      const container = el('queue-container');
      container.innerHTML = queue.map((q) => {
        const agentState = snapshot.agents[q.agent];
        const dialogOpen = agentState && agentState.status === 'waiting';
        const targetClass = q.agent === 'claude' ? 'tok-target-claude' : 'tok-target-gemini';
        return (
          '<div class="queue-row">' +
            '<span class="' + targetClass + '">@' + esc(actorName(q.agent)) + '</span>' +
            '<div class="queue-row-text">' + formatRichDisplayHtml(q.text) +
              (q.reason ? ' <span style="color:var(--ink-tertiary);">(' + esc(q.reason) + ')</span>' : '') +
            '</div>' +
            '<div style="display:flex;gap:6px;flex-shrink:0;">' +
              '<button type="button" class="mini-btn primary" data-queue-send="' + esc(q.id) + '"' +
                ((dialogOpen || sessionEnded) ? ' disabled title="' + (sessionEnded ? 'Session ended' : 'Resolve open dialog in tmux pane first') + '"' : ' title="Inject immediately even while busy"') +
              '>Send Now</button>' +
              '<button type="button" class="mini-btn" data-queue-cancel="' + esc(q.id) + '"' + (sessionEnded ? ' disabled' : '') + '>Cancel</button>' +
            '</div>' +
          '</div>'
        );
      }).join('');

      container.querySelectorAll('[data-queue-send]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (sessionEnded) return;
          const id = btn.getAttribute('data-queue-send');
          try {
            const res = await apiPost('/queue/send', { id });
            if (res && res.delivered === false) {
              showToast('Blocked: ' + (res.reason || 'dialog open in pane'), 'warn');
            } else {
              showToast('Sent queued prompt immediately');
            }
          } catch (err) {
            showToast('Error: ' + err.message, 'error');
          }
        });
      });

      container.querySelectorAll('[data-queue-cancel]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (sessionEnded) return;
          const id = btn.getAttribute('data-queue-cancel');
          try {
            await apiPost('/queue/cancel', { id });
            showToast('Cancelled queued prompt');
          } catch (err) {
            showToast('Error: ' + err.message, 'error');
          }
        });
      });
    }

    function render() {
      el('workspace-path').textContent = snapshot.workspaceRoot;
      el('git-branch').textContent = snapshot.radar && snapshot.radar.isGitRepo
        ? 'git:' + snapshot.radar.branch
        : 'no-git';
      el('lineup-pill').textContent = 'LINEUP: ' + (snapshot.lineup || 'claude+agy').toUpperCase();

      const cName = actorName('claude');
      const gName = actorName('gemini');
      el('target-btn-claude').textContent = '@claude (' + cName + ')';
      el('target-btn-gemini').textContent = '@gemini (' + gName + ')';

      renderAgentCard('claude', 'card-claude', 'alpha');
      renderAgentCard('gemini', 'card-gemini', 'omega');
      renderQueueStrip();

      // Relay circuit
      const r = snapshot.relay;
      el('hop-counter').textContent = r.hopCount + ' / ' + r.maxHops;
      let segs = '';
      const total = Math.max(1, Math.min(12, r.maxHops));
      for (let i = 0; i < total; i++) {
        const cls = i < r.hopCount
          ? (r.hopCount >= r.maxHops ? 'hop-segment capped' : 'hop-segment used')
          : 'hop-segment';
        segs += '<div class="' + cls + '"></div>';
      }
      el('hop-segments').innerHTML = segs;

      const note = !r.enabled
        ? 'PAUSED BY OPERATOR'
        : r.pausedReason === 'hop_limit_reached'
          ? 'HOP CAP REACHED — dispatch prompt or reset hops'
          : r.conserveClaude
            ? 'QUOTA SHIELD ON — Claude only woken on /review or @claude'
            : 'ACTIVE — idle wakeup + atomic Stop continuation';
      el('relay-note').textContent = note;

      el('btn-toggle-relay').textContent = r.enabled ? 'Pause Relay' : 'Resume Relay';
      el('btn-toggle-relay').className = r.enabled ? '' : 'active-toggle';
      el('btn-quota-shield').className = r.conserveClaude ? 'active-toggle' : '';
      el('btn-quota-shield').textContent = r.conserveClaude ? 'Quota Shield: ON' : 'Quota Shield: OFF';

      // Radar
      const radar = snapshot.radar;
      const conflicts = (radar && radar.claimConflicts) || [];
      const dirty = (radar && radar.dirtyFiles) || [];
      const alertPill = el('radar-alert-pill');
      if (conflicts.length > 0) {
        alertPill.className = 'pill conflict';
        alertPill.textContent = 'COLLISION: ' + conflicts.length + ' SCOPE OVERLAP';
      } else if (radar && radar.undeclaredEdits && radar.undeclaredEdits.length > 0) {
        alertPill.className = 'pill warn';
        alertPill.textContent = radar.undeclaredEdits.length + ' UNCLAIMED DIRTY FILE(S)';
      } else {
        alertPill.className = 'pill';
        alertPill.textContent = radar ? radar.diffStat.summaryLine : 'RADAR READY';
      }

      const radarContainer = el('radar-container');
      const radarSig = JSON.stringify([conflicts, dirty, actorName('claude'), actorName('gemini')]);
      if (radarSig !== lastRadarSig) {
        lastRadarSig = radarSig;
        let radarHtml = '';
        for (const c of conflicts) {
          radarHtml +=
            '<div class="radar-item conflict">' +
              '<div class="radar-row-top"><span class="tok-path">' + esc(c) + '</span><span class="pill conflict">CLAIM CONFLICT</span></div>' +
              '<div class="mono" style="font-size:11px;color:var(--ink-secondary);">Claimed by both slots — resolve scope before editing</div>' +
            '</div>';
        }
        for (const f of dirty) {
          const ownerDisplay = f.claimedBy && f.claimedBy[0] ? actorName(f.claimedBy[0]) : '';
          const tag = f.state === 'conflict'
            ? '<span class="pill conflict">BOTH CLAIMED</span>'
            : f.state === 'claimed'
              ? '<span class="pill live">OWNER: ' + esc(ownerDisplay) + '</span>'
              : '<span class="pill warn">UNCLAIMED</span>';
          radarHtml +=
            '<div class="radar-item' + (f.state === 'conflict' ? ' conflict' : '') + '">' +
              '<div class="radar-row-top"><span>[' + esc(f.gitCode.trim() || 'M') + '] <span class="tok-path">' + esc(f.path) + '</span></span>' + tag + '</div>' +
            '</div>';
        }
        radarContainer.innerHTML = radarHtml || '<div class="empty-state">Zero claim collisions · working tree clean</div>';
      }

      // Blackboard
      const board = snapshot.board || [];
      el('board-count').textContent = board.length + ' item' + (board.length === 1 ? '' : 's');
      const boardSig = JSON.stringify(board);
      if (boardSig !== lastBoardSig) {
        lastBoardSig = boardSig;
        const boardNode = el('board-container');
        boardNode.innerHTML = board.length === 0
          ? '<div class="empty-state">No contracts, tasks, or duel findings posted yet</div>'
          : board.slice().reverse().map((item, revIdx) => {
              const boardNum = board.length - revIdx;
              const authorLabel = actorName(item.author);
              let detailHtml = '';
              if (item.detail) {
                if (item.detail.length > 360) {
                  const isOpen = expandedBoardIds.has(item.id) ? ' open' : '';
                  detailHtml =
                    '<div class="mono" style="font-size:11px;color:var(--ink-secondary);white-space:pre-wrap;overflow-wrap:anywhere;">' + formatRichDisplayHtml(item.detail.slice(0, 280)) + '…</div>' +
                    '<details class="board-details" data-board-id="' + esc(item.id) + '"' + isOpen + '>' +
                      '<summary>Full detail (' + item.detail.length + ' chars)</summary>' +
                      '<pre class="msg-body" style="margin-top:4px;">' + formatRichDisplayHtml(item.detail) + '</pre>' +
                    '</details>';
                } else {
                  detailHtml = '<div class="mono" style="font-size:11px;color:var(--ink-secondary);white-space:pre-wrap;overflow-wrap:anywhere;">' + formatRichDisplayHtml(item.detail) + '</div>';
                }
              }
              return (
                '<div class="board-item" data-board-num="' + boardNum + '">' +
                  '<div class="radar-row-top">' +
                    '<span style="font-weight:600;color:var(--ink-primary);"><span class="mono" style="color:var(--ink-muted);margin-right:4px;">#' + boardNum + '</span>[' + esc(item.kind.toUpperCase()) + '] ' + formatRichDisplayHtml(item.title) + '</span>' +
                    '<span class="pill">' + esc(item.status) + ' · ' + esc(authorLabel) + '</span>' +
                  '</div>' +
                  detailHtml +
                '</div>'
              );
            }).join('');
        boardNode.querySelectorAll('details[data-board-id]').forEach((d) => {
          d.addEventListener('toggle', () => {
            const id = d.getAttribute('data-board-id');
            if (!id) return;
            if (d.open) expandedBoardIds.add(id);
            else expandedBoardIds.delete(id);
          });
        });
      }

      // Feed
      const msgs = snapshot.recentMessages || [];
      el('feed-count').textContent = msgs.length + ' packet' + (msgs.length === 1 ? '' : 's');
      const feedSig = JSON.stringify(msgs.map((m) => [m.id, m.hop, m.wakeDispatched]));
      if (feedSig !== lastFeedSig) {
        lastFeedSig = feedSig;
        renderFeedList(msgs);
      }
    }

    function renderFeedList(msgs) {
      const feedNode = el('feed-container');
      const wasAtBottom = feedNode.scrollHeight - feedNode.scrollTop - feedNode.clientHeight < 60;
      feedNode.innerHTML = msgs.length === 0
        ? '<div class="empty-state">Squad channel clear — dispatch a prompt or trigger /split, /duel, /review, or /baton below.</div>'
        : msgs.map((m) => {
            const time = new Date(m.ts).toLocaleTimeString([], { hour12: false });
            const fromDisplay = actorName(m.from).toUpperCase();
            const toDisplay = actorName(m.to).toUpperCase();
            const files = m.filesChanged && m.filesChanged.length
              ? '<div class="agent-claims">' + m.filesChanged.map((f) => '<span class="claim-chip">' + esc(f) + '</span>').join('') + '</div>'
              : '';

            let bodyHtml = '';
            if (m.body && m.body !== m.summary) {
              const lines = m.body.split('\\n');
              const isLong = lines.length > 14 || m.body.length > 900;
              const isExpanded = expandedMsgIds.has(m.id);
              if (isLong && !isExpanded) {
                const preview = lines.slice(0, 12).join('\\n').slice(0, 820);
                bodyHtml =
                  '<pre class="msg-body">' + formatRichDisplayHtml(preview) + '…</pre>' +
                  '<button type="button" class="mini-btn expand-msg-btn" data-toggle-msg="' + esc(m.id) + '" style="align-self:flex-start;">Expand full message (' + lines.length + ' lines)</button>';
              } else if (isLong && isExpanded) {
                bodyHtml =
                  '<pre class="msg-body">' + formatRichDisplayHtml(m.body) + '</pre>' +
                  '<button type="button" class="mini-btn expand-msg-btn" data-toggle-msg="' + esc(m.id) + '" style="align-self:flex-start;">Collapse</button>';
              } else {
                bodyHtml = '<pre class="msg-body">' + formatRichDisplayHtml(m.body) + '</pre>';
              }
            }

            return (
              '<article class="msg-row from-' + esc(m.from) + '">' +
                '<div class="msg-meta">' +
                  '<div class="msg-route"><span>' + esc(fromDisplay) + ' → ' + esc(toDisplay) + '</span><span>·</span><span>' + esc(m.kind) + '</span></div>' +
                  '<span class="tabular">hop ' + esc(m.hop) + ' · ' + esc(time) + '</span>' +
                '</div>' +
                '<div class="msg-summary">' + formatRichDisplayHtml(m.summary) + '</div>' +
                bodyHtml +
                files +
              '</article>'
            );
          }).join('');

      feedNode.querySelectorAll('[data-toggle-msg]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.getAttribute('data-toggle-msg');
          if (!id) return;
          if (expandedMsgIds.has(id)) expandedMsgIds.delete(id);
          else expandedMsgIds.add(id);
          renderFeedList(snapshot.recentMessages || []);
        });
      });

      if (wasAtBottom) {
        feedNode.scrollTop = feedNode.scrollHeight;
      }
    }

    // Live Highlighted Composer & Command Palette Sync
    function getMatchingCommands(prefix) {
      const clean = prefix.toLowerCase();
      return COMMAND_SPECS.filter((spec) =>
        spec.name.startsWith(clean) || (spec.aliases || []).some((a) => a.startsWith(clean))
      );
    }

    function syncComposerOverlay() {
      if (sessionEnded) return;
      const input = el('prompt-input');
      const backdrop = el('composer-highlight');
      const palette = el('cmd-palette');
      const modeBadge = el('composer-mode-badge');
      const val = input.value;

      backdrop.innerHTML = renderTokensHtml(val, true);

      // Auto-grow wrapped height cleanly up to max-height
      input.style.height = 'auto';
      const nextHeight = Math.max(40, Math.min(152, input.scrollHeight));
      input.style.height = nextHeight + 'px';
      backdrop.scrollTop = input.scrollTop;

      const trimmed = val.trimStart();
      if (trimmed.startsWith('/')) {
        const firstSpace = trimmed.search(/\\s/);
        const cmdWord = (firstSpace === -1 ? trimmed.slice(1) : trimmed.slice(1, firstSpace)).toLowerCase();
        const exact = findCommandSpec(cmdWord);
        const matches = getMatchingCommands(cmdWord);

        if (firstSpace === -1 && matches.length > 0) {
          palette.hidden = false;
          palette.innerHTML =
            '<span style="color:var(--ink-muted);">Commands (Tab):</span>' +
            matches.slice(0, 8).map((spec, idx) => {
              const tuiOnly = !(spec.surfaces || []).includes('web');
              return (
                '<button type="button" class="cmd-suggest-chip' + (idx === (tabCycleIndex % matches.length) ? ' active' : '') + '" data-complete-cmd="' + esc(spec.name) + '">' +
                  '/' + esc(spec.name) + (spec.args ? ' <span style="color:var(--tok-arg);font-weight:400;">' + esc(spec.args) + '</span>' : '') +
                  (tuiOnly ? ' <span style="color:var(--ink-muted);">(TUI)</span>' : '') +
                '</button>'
              );
            }).join('') +
            (exact ? '<span style="color:var(--ink-tertiary);margin-left:4px;">— ' + esc(exact.description) + '</span>' : '');

          palette.querySelectorAll('[data-complete-cmd]').forEach((btn) => {
            btn.addEventListener('click', () => {
              const name = btn.getAttribute('data-complete-cmd');
              input.value = '/' + name + ' ';
              input.focus();
              syncComposerOverlay();
            });
          });
        } else if (exact) {
          palette.hidden = false;
          palette.innerHTML =
            '<span class="tok-cmd">/' + esc(exact.name) + '</span>' +
            (exact.args ? '<span class="tok-arg">' + esc(exact.args) + '</span>' : '') +
            '<span style="color:var(--ink-secondary);">— ' + esc(exact.description) + '</span>';
        } else {
          palette.hidden = false;
          palette.innerHTML =
            '<span class="tok-err">/' + esc(cmdWord) + '</span>' +
            '<span style="color:var(--sig-conflict);">Unknown command — press Tab or type /help</span>';
        }

        modeBadge.textContent = exact
          ? 'COMMAND · /' + exact.name.toUpperCase()
          : 'UNKNOWN COMMAND';
        modeBadge.style.color = exact ? 'var(--tok-cmd)' : 'var(--sig-conflict)';
      } else {
        palette.hidden = true;
        const parsed = parseInlineTarget(val, selectedTarget);
        modeBadge.textContent = 'ROUTE → @' + parsed.target.toUpperCase();
        modeBadge.style.color =
          parsed.target === 'claude' ? 'var(--sig-alpha)' :
          parsed.target === 'gemini' ? 'var(--sig-omega)' : 'var(--ink-muted)';
      }
    }

    function deleteWordBackwardInTextarea(textarea) {
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const val = textarea.value;
      if (start !== end) {
        textarea.value = val.slice(0, start) + val.slice(end);
        textarea.selectionStart = textarea.selectionEnd = start;
        return;
      }
      if (start === 0) return;
      const chars = Array.from(val.slice(0, start));
      let i = chars.length;
      while (i > 0 && /\\s/.test(chars[i - 1])) i--;
      if (i > 0) {
        const isWord = /[\\p{L}\\p{N}_]/u.test(chars[i - 1]);
        while (i > 0 && !/\\s/.test(chars[i - 1]) && /[\\p{L}\\p{N}_]/u.test(chars[i - 1]) === isWord) {
          i--;
        }
      }
      const nextBefore = chars.slice(0, i).join('');
      textarea.value = nextBefore + val.slice(start);
      textarea.selectionStart = textarea.selectionEnd = nextBefore.length;
    }

    async function apiPost(path, body) {
      const res = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      if (res.status === 401) {
        setSignedOutState(true);
        throw new Error('Signed out (401) — run "dev-squad web" or "/web" for a login link');
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || ('HTTP ' + res.status));
      }
      return res.json();
    }

    document.querySelectorAll('.target-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (sessionEnded) return;
        selectTargetButton(btn.getAttribute('data-target') || 'both');
      });
    });

    el('btn-end-session').addEventListener('click', () => {
      void requestSessionEnd({ fromButton: true });
    });

    el('btn-help-close').addEventListener('click', () => {
      const dialog = el('help-dialog');
      if (dialog && dialog.open) dialog.close();
    });

    el('help-dialog').addEventListener('click', (ev) => {
      const dialog = el('help-dialog');
      if (ev.target === dialog && dialog.open) dialog.close();
    });

    document.querySelectorAll('[data-playbook]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (sessionEnded) return;
        const pb = btn.getAttribute('data-playbook');
        if (pb === 'baton' && !(await confirmBatonAction())) {
          return;
        }
        const input = el('prompt-input');
        const arg = input.value.trim();
        try {
          const out = await apiPost('/playbook', { playbook: pb, arg });
          input.value = '';
          syncComposerOverlay();
          showToast(out.summary || ('Triggered /' + pb));
        } catch (err) {
          showToast('Error: ' + err.message, 'error');
        }
      });
    });

    el('btn-toggle-relay').addEventListener('click', async () => {
      if (sessionEnded) return;
      try {
        const nextEnabled = !snapshot.relay.enabled;
        const shouldReset = nextEnabled && snapshot.relay.hopCount >= snapshot.relay.maxHops;
        await apiPost('/relay/config', {
          enabled: nextEnabled,
          ...(shouldReset ? { resetHops: true } : {}),
        });
      } catch (err) {
        showToast('Error: ' + err.message, 'error');
      }
    });

    el('btn-reset-hops').addEventListener('click', async () => {
      if (sessionEnded) return;
      try {
        await apiPost('/relay/config', { resetHops: true });
        showToast('Hop counter reset to 0');
      } catch (err) {
        showToast('Error: ' + err.message, 'error');
      }
    });

    el('btn-quota-shield').addEventListener('click', async () => {
      if (sessionEnded) return;
      try {
        const next = !snapshot.relay.conserveClaude;
        await apiPost('/relay/config', { conserveClaude: next });
        showToast(next ? 'Quota Shield enabled for Claude' : 'Quota Shield disabled');
      } catch (err) {
        showToast('Error: ' + err.message, 'error');
      }
    });

    el('btn-refresh-radar').addEventListener('click', async () => {
      if (sessionEnded) return;
      try {
        const res = await fetch('/snapshot?radar=1', { credentials: 'same-origin' });
        if (res.status === 401) {
          setSignedOutState(true);
          return;
        }
        if (res.ok) {
          snapshot = await res.json();
          render();
          showToast('Git Collision Radar refreshed');
        } else {
          showToast('Error: Radar refresh failed (HTTP ' + res.status + ')', 'error');
        }
      } catch (err) {
        showToast('Error: ' + (err && err.message ? err.message : 'Unable to reach broker'), 'error');
      }
    });

    el('auth-unlock-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const raw = el('auth-ticket-input').value.trim();
      const errEl = el('auth-unlock-error');
      errEl.hidden = true;
      errEl.textContent = '';
      if (!raw) return;

      let ticket = '';
      try {
        if (/^https?:\\/\\//i.test(raw) || raw.startsWith('/')) {
          const parsed = new URL(raw, window.location.origin);
          ticket = (parsed.searchParams.get('ticket') || '').trim();
        } else if (!/\\s/.test(raw) && !raw.includes('/')) {
          ticket = raw;
        }
      } catch {
        ticket = '';
      }

      if (!ticket) {
        errEl.textContent = 'Paste the full /login?ticket=... link or single-use ticket token from "dev-squad web".';
        errEl.hidden = false;
        return;
      }
      window.location.href = '/login?ticket=' + encodeURIComponent(ticket);
    });

    async function handleWebSlashCommand(raw) {
      const spaceIdx = raw.search(/\\s/);
      const cmd = (spaceIdx === -1 ? raw.slice(1) : raw.slice(1, spaceIdx)).toLowerCase();
      const arg = spaceIdx === -1 ? '' : raw.slice(spaceIdx + 1).trim();

      if (cmd === 'split' || cmd === 'duel' || cmd === 'debate' || cmd === 'review' || cmd === 'baton' || cmd === 'handoff') {
        const pb = cmd === 'debate' ? 'duel' : cmd === 'handoff' ? 'baton' : cmd;
        if (pb === 'baton' && !(await confirmBatonAction())) {
          return false;
        }
        const out = await apiPost('/playbook', { playbook: pb, arg });
        showToast(out.summary || ('Triggered /' + pb));
        return true;
      }

      if (cmd === 'exit' || cmd === 'quit' || cmd === 'q') {
        const lowerArg = arg.toLowerCase();
        if (lowerArg !== '' && lowerArg !== 'now') {
          showToast('Usage: /exit [now]', 'warn');
          return false;
        }
        return requestSessionEnd({ forceConfirm: lowerArg === 'now', fromButton: false });
      }

      if (cmd === 'pause') {
        await apiPost('/relay/config', { enabled: false });
        showToast('Auto-relay paused.');
        return true;
      }

      if (cmd === 'resume') {
        await apiPost('/relay/config', { enabled: true, resetHops: true });
        showToast('Auto-relay active (hops reset to 0).');
        return true;
      }

      if (cmd === 'conserve' || cmd === 'shield') {
        const next = arg === 'on' ? true : arg === 'off' ? false : !snapshot.relay.conserveClaude;
        await apiPost('/relay/config', { conserveClaude: next });
        showToast(next ? 'Quota Shield enabled for Claude' : 'Quota Shield disabled');
        return true;
      }

      if (cmd === 'hops') {
        if (!arg || arg.toLowerCase() === 'reset') {
          await apiPost('/relay/config', { resetHops: true });
          showToast('Hop counter reset to 0');
          return true;
        }
        const n = Number(arg);
        if (!Number.isFinite(n) || n < 1 || n > 50) {
          showToast('Usage: /hops <1-50> or /hops reset');
          return false;
        }
        await apiPost('/relay/config', { maxHops: Math.floor(n) });
        showToast('Max auto-relay hops set to ' + Math.floor(n));
        return true;
      }

      if (cmd === 'idle' || cmd === 'reset') {
        const lower = arg.toLowerCase();
        const slots =
          lower === 'claude' || lower === 'alpha' || lower === '@claude'
            ? ['claude']
            : lower === 'gemini' || lower === 'agy' || lower === 'omega' || lower === '@gemini'
              ? ['gemini']
              : !lower || lower === 'both' || lower === 'all' || lower === '@both'
                ? ['claude', 'gemini']
                : [];
        if (slots.length === 0) {
          showToast('Usage: /idle [claude|gemini|both]');
          return false;
        }
        for (const s of slots) {
          await apiPost('/agents/status', { agent: s, status: 'idle' });
        }
        showToast('Reset ' + slots.map(actorName).join(' & ') + ' to IDLE');
        return true;
      }

      if (cmd === 'queue') {
        const queue = snapshot.queuedPrompts || [];
        if (!arg || arg.toLowerCase() === 'list') {
          showToast(queue.length === 0 ? 'Prompt queue is empty.' : (queue.length + ' prompt(s) queued — use queue strip above to Send Now or Cancel'));
          return true;
        }
        const qParts = arg.split(/\\s+/);
        const sub = qParts[0].toLowerCase();
        const ref = qParts[1] || '1';
        if (sub === 'cancel' && ref.toLowerCase() === 'all') {
          let count = 0;
          for (const q of queue) {
            const res = await apiPost('/queue/cancel', { id: q.id });
            if (res && res.cancelled) count++;
          }
          showToast('Cancelled ' + count + ' queued prompt(s)');
          return true;
        }
        const idx = Number(ref.replace('#', '')) - 1;
        const item = queue.find((q) => q.id === ref) || queue[idx];
        if (!item) {
          showToast('Queued prompt "' + ref + '" not found.');
          return false;
        }
        if (sub === 'send') {
          const res = await apiPost('/queue/send', { id: item.id });
          showToast(res && res.delivered === false ? ('Blocked: ' + (res.reason || 'dialog open')) : 'Sent queued prompt');
          return true;
        }
        if (sub === 'cancel') {
          await apiPost('/queue/cancel', { id: item.id });
          showToast('Cancelled queued prompt');
          return true;
        }
        showToast('Usage: /queue [send|cancel] [#|all]');
        return false;
      }

      if (cmd === 'board') {
        const board = snapshot.board || [];
        if (!arg || arg.toLowerCase() === 'list') {
          showToast('Blackboard has ' + board.length + ' item(s). Add with /board Title :: Detail');
          return true;
        }
        if (!arg.includes('::') && /^#?\\d+$/.test(arg)) {
          const num = Number(arg.replace('#', ''));
          const item = board[num - 1];
          if (!item) {
            showToast('No Blackboard item #' + num + ' (total: ' + board.length + ')');
            return false;
          }
          expandedBoardIds.add(item.id);
          lastBoardSig = '';
          render();
          const card = document.querySelector('[data-board-num="' + num + '"]');
          if (card && typeof card.scrollIntoView === 'function') {
            card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
          showToast('#' + num + ' [' + item.kind + '/' + item.status + '] ' + item.title);
          return true;
        }
        const parts = arg.split('::');
        const title = parts[0].trim();
        const detail = parts.slice(1).join('::').trim();
        if (!title) {
          showToast('Usage: /board Title :: Detail');
          return false;
        }
        await apiPost('/board', { author: 'user', kind: 'task', title, detail, status: 'open' });
        showToast('Added to Squad Blackboard: "' + title + '"');
        return true;
      }

      if (cmd === 'radar') {
        try {
          const res = await fetch('/snapshot?radar=1', { credentials: 'same-origin' });
          if (res.status === 401) {
            setSignedOutState(true);
            return false;
          }
          if (res.ok) {
            snapshot = await res.json();
            render();
            showToast('Git Collision Radar refreshed');
          } else {
            showToast('Error: Radar refresh failed (HTTP ' + res.status + ')', 'error');
          }
        } catch (err) {
          showToast('Error: ' + (err && err.message ? err.message : 'Unable to reach broker'), 'error');
        }
        return true;
      }

      if (cmd === 'status') {
        const c = snapshot.agents.claude;
        const g = snapshot.agents.gemini;
        showToast(actorName('claude') + '=' + c.status + ' · ' + actorName('gemini') + '=' + g.status + ' · Hops=' + snapshot.relay.hopCount + '/' + snapshot.relay.maxHops);
        return true;
      }

      if (cmd === 'help' || cmd === '?') {
        openHelpDialog();
        return true;
      }

      if (cmd === 'detach') {
        showToast('/detach is terminal-only (run in the tmux Cockpit pane; use "dev-squad attach" later to return).', 'warn');
        return true;
      }

      const spec = findCommandSpec(cmd);
      if (spec && !(spec.surfaces || []).includes('web')) {
        showToast('/' + cmd + ' is terminal-only (run in the tmux Cockpit pane).', 'warn');
        return true;
      }

      showToast('Unknown command "/' + cmd + '". Type /help for supported commands.', 'warn');
      return false;
    }

    async function submitComposer() {
      if (sessionEnded) return;
      const input = el('prompt-input');
      const raw = input.value.trim();
      if (!raw) return;

      promptHistory.push(raw);
      historyCursor = promptHistory.length;

      try {
        if (raw.startsWith('/')) {
          const clearInput = await handleWebSlashCommand(raw);
          if (clearInput) {
            input.value = '';
            syncComposerOverlay();
          }
          return;
        }

        const parsed = parseInlineTarget(raw, selectedTarget);
        if (parsed.overridden && !parsed.prompt) {
          selectTargetButton(parsed.target);
          input.value = '';
          syncComposerOverlay();
          showToast('Active target switched to @' + parsed.target);
          return;
        }

        const resp = await apiPost('/messages/user', {
          target: parsed.target,
          text: parsed.prompt,
          resetHops: true,
          dispatchWake: true,
        });
        input.value = '';
        syncComposerOverlay();

        const deliv = resp && resp.delivery;
        if (deliv && Array.isArray(deliv.queued) && deliv.queued.length > 0) {
          const why = deliv.blocked === 'dialog' ? 'blocked on open pane dialog' : 'will deliver when idle';
          if (parsed.target === 'both' && deliv.queued.length === 1) {
            const qSlot = deliv.queued[0];
            const dSlot = qSlot === 'claude' ? 'gemini' : 'claude';
            showToast('Dispatched to @' + dSlot + '; queued for @' + qSlot + ' (' + why + ')');
          } else {
            showToast('Queued for @' + deliv.queued.join(', @') + ' (' + why + ')');
          }
        } else {
          showToast('Dispatched to @' + parsed.target);
        }
      } catch (err) {
        showToast('Error: ' + err.message, 'error');
      }
    }

    const promptInput = el('prompt-input');
    promptInput.addEventListener('input', () => {
      tabCycleIndex = 0;
      lastTabPrefix = '';
      syncComposerOverlay();
    });
    promptInput.addEventListener('scroll', () => {
      el('composer-highlight').scrollTop = promptInput.scrollTop;
    });

    promptInput.addEventListener('keydown', (e) => {
      // Ctrl+Backspace deterministic word deletion across all platforms/browsers
      if (e.key === 'Backspace' && e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        deleteWordBackwardInTextarea(promptInput);
        syncComposerOverlay();
        return;
      }

      // Tab command completion (or target cycling when empty)
      if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const val = promptInput.value;
        if (!val.trim()) {
          e.preventDefault();
          const order = ['both', 'claude', 'gemini'];
          const next = order[(order.indexOf(selectedTarget) + 1) % order.length];
          selectTargetButton(next);
          showToast('Target → @' + next);
          return;
        }
        if (val.startsWith('/') && !/\\s/.test(val)) {
          e.preventDefault();
          const prefix = lastTabPrefix || val.slice(1).toLowerCase();
          const matches = getMatchingCommands(prefix);
          if (matches.length > 0) {
            lastTabPrefix = prefix;
            const chosen = matches[tabCycleIndex % matches.length];
            tabCycleIndex++;
            promptInput.value = matches.length === 1 ? ('/' + chosen.name + ' ') : ('/' + chosen.name);
            promptInput.selectionStart = promptInput.selectionEnd = promptInput.value.length;
            if (matches.length === 1) {
              lastTabPrefix = '';
              tabCycleIndex = 0;
            }
            syncComposerOverlay();
          }
          return;
        }
      }

      // Enter submits, Shift+Enter inserts newline
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void submitComposer();
        return;
      }

      // History Up / Down when single-line or at top/bottom boundary
      if (e.key === 'ArrowUp' && promptHistory.length > 0 && !promptInput.value.slice(0, promptInput.selectionStart).includes('\\n')) {
        e.preventDefault();
        historyCursor = Math.max(0, historyCursor - 1);
        promptInput.value = promptHistory[historyCursor] || '';
        promptInput.selectionStart = promptInput.selectionEnd = promptInput.value.length;
        syncComposerOverlay();
        return;
      }
      if (e.key === 'ArrowDown' && promptHistory.length > 0 && !promptInput.value.slice(promptInput.selectionEnd).includes('\\n')) {
        e.preventDefault();
        historyCursor = Math.min(promptHistory.length, historyCursor + 1);
        promptInput.value = promptHistory[historyCursor] || '';
        promptInput.selectionStart = promptInput.selectionEnd = promptInput.value.length;
        syncComposerOverlay();
      }
    });

    el('dispatch-form').addEventListener('submit', (e) => {
      e.preventDefault();
      void submitComposer();
    });

    render();
    syncComposerOverlay();

    let es = null;
    function connectEvents() {
      if (sessionEnded) return;
      es = new EventSource('/events');
      es.addEventListener('snapshot', (ev) => {
        if (sessionEnded) return;
        try {
          snapshot = JSON.parse(ev.data);
          setSignedOutState(false);
          render();
        } catch {}
      });
      es.addEventListener('ended', () => {
        enterSessionEndedState();
      });
      es.onerror = async () => {
        if (sessionEnded) return;
        try {
          const probe = await fetch('/snapshot', { credentials: 'same-origin' });
          if (sessionEnded) return;
          if (probe.status === 401) {
            if (es) {
              es.close();
              es = null;
            }
            setSignedOutState(true);
            return;
          }
        } catch {}
        if (sessionEnded) return;
        const badge = el('sse-status');
        badge.className = 'pill warn';
        badge.textContent = 'RECONNECTING...';
      };
      es.onopen = () => {
        if (sessionEnded) return;
        setSignedOutState(false);
        const badge = el('sse-status');
        badge.className = 'pill live';
        badge.innerHTML = '<span class="dot pulse"></span>SSE LIVE';
      };
    }
    connectEvents();
  </script>
</body>
</html>`;
}
