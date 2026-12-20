import type { SessionSnapshot } from '../shared/protocol.js';

function escapeHtmlJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export function renderMissionControlHtml(initialSnapshot: SessionSnapshot): string {
  const bootstrapJson = escapeHtmlJson(initialSnapshot);

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>dev-squad · Flight Deck (${initialSnapshot.sessionId})</title>
  <style>
    :root {
      color-scheme: dark;
      --deck-canvas: #0b0d10;
      --deck-panel: #11141a;
      --deck-raised: #161b23;
      --deck-inset: #07090c;
      --deck-edge: rgba(255, 255, 255, 0.075);
      --deck-edge-strong: rgba(255, 255, 255, 0.15);
      --deck-focus: rgba(79, 209, 197, 0.42);

      --ink-primary: #eef2f6;
      --ink-secondary: #a5b0bf;
      --ink-tertiary: #6d7888;
      --ink-muted: #4a5464;

      --sig-alpha: #e5a952;
      --sig-alpha-soft: rgba(229, 169, 82, 0.13);
      --sig-omega: #4fd1c5;
      --sig-omega-soft: rgba(79, 209, 197, 0.13);
      --sig-ok: #3ecf8e;
      --sig-ok-soft: rgba(62, 207, 142, 0.13);
      --sig-warn: #f59e0b;
      --sig-warn-soft: rgba(245, 158, 11, 0.14);
      --sig-conflict: #f43f5e;
      --sig-conflict-soft: rgba(244, 63, 94, 0.15);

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

    .tabular {
      font-variant-numeric: tabular-nums;
    }

    .mono {
      font-family: var(--font-mono);
    }

    .shell {
      display: grid;
      grid-template-rows: auto auto 1fr auto;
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

    .pill.conflict {
      color: var(--sig-conflict);
      border-color: rgba(244, 63, 94, 0.35);
      background: var(--sig-conflict-soft);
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

    .agent-card.alpha {
      border-left: 2px solid var(--sig-alpha);
    }

    .agent-card.omega {
      border-left: 2px solid var(--sig-omega);
    }

    .agent-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .agent-name {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 600;
      font-size: 15px;
      letter-spacing: -0.01em;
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
      border-radius: 5px;
      background: var(--deck-inset);
      border: 1px solid var(--deck-edge);
      color: var(--ink-secondary);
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

    /* Main Workspace Columns: Focal Feed (left 62%) + Blackboard & Git Collision Radar (right 38%) */
    .workspace-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.55fr) minmax(340px, 1fr);
      gap: 12px;
      min-height: 0;
    }

    @media (max-width: 1024px) {
      .workspace-grid {
        grid-template-columns: 1fr;
      }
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
    }

    .msg-body {
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--ink-secondary);
      white-space: pre-wrap;
      word-break: break-word;
      margin: 0;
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
      border-color: rgba(244, 63, 94, 0.45);
      background: var(--sig-conflict-soft);
    }

    .radar-row-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-family: var(--font-mono);
      font-size: 12px;
    }

    .empty-state {
      color: var(--ink-muted);
      font-family: var(--font-mono);
      font-size: 12px;
      padding: 18px 8px;
      text-align: center;
    }

    /* Command & Playbook Dock */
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

    .dispatch-form {
      display: flex;
      gap: 8px;
    }

    .dispatch-input {
      flex: 1;
      background: var(--deck-inset);
      border: 1px solid var(--deck-edge-strong);
      border-radius: 6px;
      color: var(--ink-primary);
      font-family: var(--font-mono);
      font-size: 13px;
      padding: 8px 12px;
      min-height: 40px;
    }

    .toast {
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--sig-omega);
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
      <div style="display:flex;align-items:center;gap:8px;">
        <span id="radar-alert-pill" class="pill"></span>
        <span id="sse-status" class="pill live"><span class="dot pulse"></span>SSE LIVE</span>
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
            <button type="button" id="btn-refresh-radar" style="min-height:26px;padding:3px 8px;font-size:11px;">Scan Now</button>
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

    <footer class="command-dock">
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
      <form class="dispatch-form" id="dispatch-form">
        <input
          type="text"
          id="prompt-input"
          class="dispatch-input"
          placeholder="Dispatch prompt to active panes (or type goal and click /split, /duel, /review, /baton)..."
          autocomplete="off"
        />
        <button type="submit" class="primary" style="min-height:40px;padding:0 18px;">Dispatch ↵</button>
      </form>
    </footer>
  </div>

  <script>
    let snapshot = ${bootstrapJson};
    let selectedTarget = 'both';

    const el = (id) => document.getElementById(id);
    const esc = (s) => String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

    function showToast(text) {
      const node = el('toast-msg');
      node.textContent = text;
      setTimeout(() => {
        if (node.textContent === text) node.textContent = '';
      }, 3600);
    }

    function renderAgentCard(slot, containerId, accentClass) {
      const a = snapshot.agents[slot];
      const profile = a.profile || { displayName: slot, roleTitle: '', badge: slot.toUpperCase() };
      const statusColor =
        a.status === 'busy' ? 'var(--sig-warn)' :
        a.status === 'idle' ? 'var(--sig-ok)' : 'var(--ink-tertiary)';
      const claims = (a.claimedFiles || []).length > 0
        ? a.claimedFiles.map((f) => '<span class="claim-chip">' + esc(f) + '</span>').join('')
        : '<span class="mono" style="font-size:11px;color:var(--ink-muted);">No claimed scope yet</span>';

      el(containerId).innerHTML =
        '<div class="agent-head">' +
          '<div class="agent-name">' +
            '<span class="slot-badge ' + accentClass + '">' + esc(profile.badge) + '</span>' +
            '<span>' + esc(profile.displayName) + '</span>' +
          '</div>' +
          '<span class="pill" style="color:' + statusColor + ';"><span class="dot' + (a.status === 'busy' ? ' pulse' : '') + '"></span>' + esc(a.status.toUpperCase()) + '</span>' +
        '</div>' +
        '<div class="agent-role">' + esc(profile.roleTitle) + '</div>' +
        '<div class="agent-claims">' + claims + '</div>' +
        (a.lastSummary ? '<div class="mono" style="font-size:11px;color:var(--ink-secondary);margin-top:2px;">Last: ' + esc(a.lastSummary) + '</div>' : '');
    }

    function render() {
      el('workspace-path').textContent = snapshot.workspaceRoot;
      el('git-branch').textContent = snapshot.radar && snapshot.radar.isGitRepo
        ? 'git:' + snapshot.radar.branch
        : 'no-git';
      el('lineup-pill').textContent = 'LINEUP: ' + (snapshot.lineup || 'claude+agy').toUpperCase();

      const cName = (snapshot.agents.claude.profile && snapshot.agents.claude.profile.displayName) || 'claude';
      const gName = (snapshot.agents.gemini.profile && snapshot.agents.gemini.profile.displayName) || 'gemini';
      el('target-btn-claude').textContent = '@claude (' + cName + ')';
      el('target-btn-gemini').textContent = '@gemini (' + gName + ')';

      renderAgentCard('claude', 'card-claude', 'alpha');
      renderAgentCard('gemini', 'card-gemini', 'omega');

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
      let radarHtml = '';
      for (const c of conflicts) {
        radarHtml +=
          '<div class="radar-item conflict">' +
            '<div class="radar-row-top"><span>' + esc(c) + '</span><span class="pill conflict">CLAIM CONFLICT</span></div>' +
            '<div class="mono" style="font-size:11px;color:var(--ink-secondary);">Claimed by both slots — resolve scope before editing</div>' +
          '</div>';
      }
      for (const f of dirty) {
        const tag = f.state === 'conflict'
          ? '<span class="pill conflict">BOTH CLAIMED</span>'
          : f.state === 'claimed'
            ? '<span class="pill live">OWNER: ' + esc(f.claimedBy[0]) + '</span>'
            : '<span class="pill warn">UNCLAIMED</span>';
        radarHtml +=
          '<div class="radar-item' + (f.state === 'conflict' ? ' conflict' : '') + '">' +
            '<div class="radar-row-top"><span>[' + esc(f.gitCode.trim() || 'M') + '] ' + esc(f.path) + '</span>' + tag + '</div>' +
          '</div>';
      }
      radarContainer.innerHTML = radarHtml || '<div class="empty-state">Zero claim collisions · working tree clean</div>';

      // Blackboard
      const board = snapshot.board || [];
      el('board-count').textContent = board.length + ' item' + (board.length === 1 ? '' : 's');
      el('board-container').innerHTML = board.length === 0
        ? '<div class="empty-state">No contracts, tasks, or duel findings posted yet</div>'
        : board.slice().reverse().map((item) =>
            '<div class="board-item">' +
              '<div class="radar-row-top">' +
                '<span style="font-weight:600;color:var(--ink-primary);">[' + esc(item.kind.toUpperCase()) + '] ' + esc(item.title) + '</span>' +
                '<span class="pill">' + esc(item.status) + ' · ' + esc(item.author) + '</span>' +
              '</div>' +
              (item.detail ? '<div class="mono" style="font-size:11px;color:var(--ink-secondary);white-space:pre-wrap;">' + esc(item.detail.slice(0, 360)) + '</div>' : '') +
            '</div>'
          ).join('');

      // Feed
      const msgs = snapshot.recentMessages || [];
      el('feed-count').textContent = msgs.length + ' packet' + (msgs.length === 1 ? '' : 's');
      const feedNode = el('feed-container');
      const wasAtBottom = feedNode.scrollHeight - feedNode.scrollTop - feedNode.clientHeight < 60;
      feedNode.innerHTML = msgs.length === 0
        ? '<div class="empty-state">Squad channel clear — dispatch a prompt or trigger /split, /duel, /review, or /baton below.</div>'
        : msgs.map((m) => {
            const time = new Date(m.ts).toLocaleTimeString([], { hour12: false });
            const files = m.filesChanged && m.filesChanged.length
              ? '<div class="agent-claims">' + m.filesChanged.map((f) => '<span class="claim-chip">' + esc(f) + '</span>').join('') + '</div>'
              : '';
            return (
              '<article class="msg-row from-' + esc(m.from) + '">' +
                '<div class="msg-meta">' +
                  '<div class="msg-route"><span>' + esc(m.from.toUpperCase()) + ' → ' + esc(m.to.toUpperCase()) + '</span><span>·</span><span>' + esc(m.kind) + '</span></div>' +
                  '<span class="tabular">hop ' + esc(m.hop) + ' · ' + esc(time) + '</span>' +
                '</div>' +
                '<div class="msg-summary">' + esc(m.summary) + '</div>' +
                (m.body && m.body !== m.summary ? '<pre class="msg-body">' + esc(m.body) + '</pre>' : '') +
                files +
              '</article>'
            );
          }).join('');
      if (wasAtBottom) {
        feedNode.scrollTop = feedNode.scrollHeight;
      }
    }

    async function apiPost(path, body) {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || ('HTTP ' + res.status));
      }
      return res.json();
    }

    document.querySelectorAll('.target-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedTarget = btn.getAttribute('data-target') || 'both';
        document.querySelectorAll('.target-btn').forEach((b) => {
          b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
        });
      });
    });

    document.querySelectorAll('[data-playbook]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const pb = btn.getAttribute('data-playbook');
        const input = el('prompt-input');
        const arg = input.value.trim();
        try {
          const out = await apiPost('/playbook', { playbook: pb, arg });
          input.value = '';
          showToast(out.summary || ('Triggered /' + pb));
        } catch (err) {
          showToast('Error: ' + err.message);
        }
      });
    });

    el('btn-toggle-relay').addEventListener('click', async () => {
      await apiPost('/relay/config', { enabled: !snapshot.relay.enabled });
    });

    el('btn-reset-hops').addEventListener('click', async () => {
      await apiPost('/relay/config', { resetHops: true });
      showToast('Hop counter reset to 0');
    });

    el('btn-quota-shield').addEventListener('click', async () => {
      const next = !snapshot.relay.conserveClaude;
      await apiPost('/relay/config', { conserveClaude: next });
      showToast(next ? 'Quota Shield enabled for Claude' : 'Quota Shield disabled');
    });

    el('btn-refresh-radar').addEventListener('click', async () => {
      const res = await fetch('/snapshot?radar=1');
      if (res.ok) {
        snapshot = await res.json();
        render();
        showToast('Git Collision Radar refreshed');
      }
    });

    el('dispatch-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = el('prompt-input');
      const raw = input.value.trim();
      if (!raw) return;

      // Support slash playbooks typed directly into the web prompt box
      const pbMatch = raw.match(/^\\/(split|duel|review|baton)(?:\\s+(.*))?$/i);
      try {
        if (pbMatch) {
          const out = await apiPost('/playbook', {
            playbook: pbMatch[1].toLowerCase(),
            arg: pbMatch[2] || '',
          });
          input.value = '';
          showToast(out.summary);
          return;
        }
        await apiPost('/messages/user', {
          target: selectedTarget,
          text: raw,
          resetHops: true,
          dispatchWake: true,
        });
        input.value = '';
        showToast('Dispatched to @' + selectedTarget);
      } catch (err) {
        showToast('Error: ' + err.message);
      }
    });

    render();

    const es = new EventSource('/events');
    es.addEventListener('snapshot', (ev) => {
      try {
        snapshot = JSON.parse(ev.data);
        render();
      } catch {}
    });
    es.onerror = () => {
      const badge = el('sse-status');
      badge.className = 'pill warn';
      badge.textContent = 'RECONNECTING...';
    };
    es.onopen = () => {
      const badge = el('sse-status');
      badge.className = 'pill live';
      badge.innerHTML = '<span class="dot pulse"></span>SSE LIVE';
    };
  </script>
</body>
</html>`;
}
