import fs from 'node:fs';
import http from 'node:http';
import { getBrokerSocketPath } from '../shared/paths.js';
import { findUnfinishedWork, type SessionEndResult } from '../shared/session-end.js';
import {
  type AgentId,
  type AgentRunStatus,
  type BoardItemKind,
  type BoardItemStatus,
  type DispatchResult,
  type DispatchTarget,
  type PaneProbe,
  type PeerMessageKind,
  type SessionSnapshot,
  type SquadLineup,
  type WakeHandler,
  type WakeResult,
} from '../shared/protocol.js';
import { PromptDispatcher } from './dispatcher.js';
import { type PollStopResult, RelayEngine } from './relay.js';
import { SessionStateStore } from './state.js';
import { WebAuth } from './web-auth.js';

export type UserDispatchHandler = (req: {
  target: DispatchTarget;
  text: string;
}) => Promise<DispatchResult>;

export type PlaybookTriggerHandler = (req: {
  playbook: 'split' | 'duel' | 'review' | 'baton';
  arg: string;
}) => Promise<{ ok: boolean; summary: string }>;

export type WebUiRenderer = (snapshot: SessionSnapshot) => string;

export interface BrokerServerOptions {
  sessionId: string;
  workspaceRoot: string;
  tmuxSessionName: string;
  lineup?: SquadLineup;
  maxHops?: number;
  relayEnabled?: boolean;
  conserveClaude?: boolean;
  onWakeAgent?: WakeHandler;
  /** Pastes text into one agent's pane. The broker decides when it is safe to call. */
  onUserDispatch?: UserDispatchHandler;
  /** Reads what an agent's pane shows; enables the dialog guard and the status watchdog. */
  onProbeAgent?: (agent: AgentId) => Promise<PaneProbe>;
  probeIntervalMs?: number;
  onPlaybookTrigger?: PlaybookTriggerHandler;
  /** Shuts down the whole session. Called after the reply to POST /session/end is sent. */
  onEndSession?: () => Promise<void>;
  renderWebUi?: WebUiRenderer;
  enableWebPort?: number | boolean; // true or 0 => ephemeral localhost port; number => fixed localhost port
}

export interface RunningBroker {
  socketPath: string;
  sessionDir: string;
  webUrl?: string;
  store: SessionStateStore;
  getSnapshot(): SessionSnapshot;
  broadcastSnapshot(refreshRadar?: boolean): void;
  /** Delivers a user prompt, or queues it while the agent is busy or showing a dialog. */
  dispatchPrompt(target: DispatchTarget, text: string): Promise<WakeResult>;
  /** A single-use dashboard sign-in link, or undefined when the web port is off. */
  createWebLoginUrl(): string | undefined;
  close(): Promise<void>;
}

const VALID_AGENTS = new Set<AgentId>(['claude', 'gemini']);
const VALID_TARGETS = new Set<DispatchTarget>(['claude', 'gemini', 'both']);
const VALID_STATUSES = new Set<AgentRunStatus>([
  'starting',
  'idle',
  'busy',
  'waiting',
  'limited',
  'offline',
]);
const VALID_PEER_KINDS = new Set<PeerMessageKind>([
  'handoff',
  'question',
  'review_request',
  'review_result',
  'status',
]);
const VALID_BOARD_KINDS = new Set<BoardItemKind>([
  'contract',
  'task',
  'finding',
  'decision',
  'baton',
]);
const VALID_BOARD_STATUSES = new Set<BoardItemStatus>([
  'open',
  'agreed',
  'done',
  'blocked',
]);

/** Thrown by brokerRequest when the broker answered with an error status. */
export class BrokerHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'BrokerHttpError';
  }
}

class BadRequestError extends Error {}

/**
 * Checked before the login: the Host check defeats DNS rebinding; Origin and Content-Type stop
 * other sites from posting prompts through a signed-in browser.
 */
function rejectUntrustedWebRequest(
  req: http.IncomingMessage,
): { status: number; error: string } | null {
  const port = req.socket.localPort;
  const host = req.headers.host?.toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
    return { status: 403, error: 'Host not allowed' };
  }
  const { origin } = req.headers;
  if (origin !== undefined && origin !== `http://${host}`) {
    return { status: 403, error: 'Origin not allowed' };
  }
  if (req.method === 'POST') {
    const type = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
    if (type !== 'application/json') {
      return { status: 415, error: 'Content-Type must be application/json' };
    }
  }
  return null;
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) {
      throw new BadRequestError('Request body exceeds 2MB limit');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BadRequestError('Request body is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BadRequestError('Expected JSON object body');
  }
  return parsed as Record<string, unknown>;
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export async function startBrokerServer(
  options: BrokerServerOptions,
): Promise<RunningBroker> {
  const socketPath = getBrokerSocketPath(options.sessionId);
  try {
    fs.unlinkSync(socketPath);
  } catch {
    // ignore if absent
  }

  const store = new SessionStateStore({
    sessionId: options.sessionId,
    workspaceRoot: options.workspaceRoot,
    tmuxSessionName: options.tmuxSessionName,
    lineup: options.lineup,
    maxHops: options.maxHops,
    relayEnabled: options.relayEnabled,
    conserveClaude: options.conserveClaude,
  });

  const sseClients = new Set<http.ServerResponse>();

  const broadcastSnapshot = (refreshRadar = false): void => {
    if (sseClients.size === 0) return;
    if (refreshRadar) {
      void store.refreshRadar().then(() => broadcastSnapshot());
    }
    const payload = JSON.stringify(getSnapshot());
    const frame = `event: snapshot\ndata: ${payload}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const { onUserDispatch } = options;
  const dispatcher = new PromptDispatcher({
    store,
    paste: onUserDispatch && ((agent, text) => onUserDispatch({ target: agent, text })),
    wake: options.onWakeAgent,
    probe: options.onProbeAgent,
    onChange: () => broadcastSnapshot(),
  });
  const relayEngine = new RelayEngine(
    store,
    options.onWakeAgent && ((req) => dispatcher.wake(req)),
    (agent) => dispatcher.scheduleFlush(agent),
  );
  dispatcher.relay = relayEngine;
  let webAuth: WebAuth | undefined;

  const getSnapshot = (): SessionSnapshot => ({
    ...store.getSnapshot(),
    queuedPrompts: dispatcher.list(),
  });

  const keepAliveTimer = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': keepalive\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 15_000);
  keepAliveTimer.unref();

  const requestHandler = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    fromWeb = false,
  ): Promise<void> => {
    const method = req.method || 'GET';
    const target = req.url || '/';

    try {
      if (!URL.canParse(target, 'http://localhost')) {
        throw new BadRequestError('Malformed request URL');
      }
      const parsedUrl = new URL(target, 'http://localhost');
      const pathname = parsedUrl.pathname;

      if (fromWeb && method === 'GET' && pathname === '/login') {
        webAuth?.handleLogin(parsedUrl.searchParams.get('ticket'), res);
        return;
      }
      if (fromWeb && !webAuth?.isSignedIn(req)) {
        if (method === 'GET' && (pathname === '/' || pathname === '/ui')) {
          webAuth?.sendSignedOut(res);
        } else {
          sendJson(res, 401, { error: 'Signed out. Type /web in the cockpit for a new link.' });
        }
        return;
      }

      if (!fromWeb && method === 'GET' && pathname === '/web/login-url') {
        if (!webAuth) {
          sendJson(res, 404, { error: 'The web dashboard is disabled for this session' });
          return;
        }
        const login = webAuth.createLogin();
        sendJson(res, 200, { ...login, launcherPath: webAuth.writeLauncher(login.url) });
        return;
      }

      if (method === 'GET' && (pathname === '/' || pathname === '/ui')) {
        await store.refreshRadar();
        const html = options.renderWebUi
          ? options.renderWebUi(getSnapshot())
          : '<!doctype html><title>dev-squad</title><p>Web Mission Control renderer not attached.</p>';
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true, sessionId: options.sessionId });
        return;
      }

      if (method === 'GET' && pathname === '/snapshot') {
        if (parsedUrl.searchParams.get('radar') === '1') {
          await store.refreshRadar();
        }
        sendJson(res, 200, getSnapshot());
        return;
      }

      if (method === 'GET' && pathname === '/radar') {
        await store.refreshRadar();
        sendJson(res, 200, { radar: store.getRadar() });
        return;
      }

      if (method === 'GET' && pathname === '/board') {
        sendJson(res, 200, { items: store.getBoard() });
        return;
      }

      if (method === 'GET' && pathname === '/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(
          `event: snapshot\ndata: ${JSON.stringify(getSnapshot())}\n\n`,
        );
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (method === 'POST' && pathname === '/messages/peer') {
        const body = await readJsonBody(req);
        const from = body.from as AgentId;
        const to = body.to as AgentId;
        const kind = body.kind as PeerMessageKind;
        const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
        const msgBody = typeof body.body === 'string' ? body.body : '';
        const filesChanged = Array.isArray(body.filesChanged)
          ? body.filesChanged.filter((x): x is string => typeof x === 'string')
          : undefined;

        if (!VALID_AGENTS.has(from) || !VALID_AGENTS.has(to)) {
          sendJson(res, 400, { error: 'Invalid from/to agent id' });
          return;
        }
        if (!VALID_PEER_KINDS.has(kind)) {
          sendJson(res, 400, { error: 'Invalid peer message kind' });
          return;
        }
        if (!summary) {
          sendJson(res, 400, { error: 'summary is required' });
          return;
        }

        const result = await relayEngine.handlePeerSend({
          from,
          to,
          kind,
          summary,
          body: msgBody,
          filesChanged,
        });
        broadcastSnapshot();
        sendJson(res, 200, { ...result, peerStatus: store.getAgent(to).status });
        return;
      }

      if (method === 'POST' && pathname === '/session/end') {
        const { confirm } = await readJsonBody(req);
        const { onEndSession } = options;
        if (!onEndSession) {
          sendJson(res, 501, { error: 'This session cannot be ended from here' });
          return;
        }
        const blockers = findUnfinishedWork(getSnapshot());
        const ending = confirm === true || blockers.length === 0;
        if (ending) {
          res.once('close', () => {
            onEndSession().catch((err: unknown) => {
              console.error('[dev-squad] Failed to end the session:', err);
            });
          });
        }
        const result: SessionEndResult = { ending, blockers };
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/queue/cancel') {
        const { id } = await readJsonBody(req);
        sendJson(res, 200, { cancelled: typeof id === 'string' && dispatcher.cancel(id) });
        return;
      }

      if (method === 'POST' && pathname === '/queue/send') {
        const { id } = await readJsonBody(req);
        const sent = typeof id === 'string' ? await dispatcher.sendNow(id) : null;
        if (!sent) {
          sendJson(res, 404, { error: 'That prompt is no longer queued' });
          return;
        }
        sendJson(res, 200, sent);
        return;
      }

      if (method === 'POST' && pathname === '/messages/user') {
        const body = await readJsonBody(req);
        const target = body.target as DispatchTarget;
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        const resetHops =
          typeof body.resetHops === 'boolean' ? body.resetHops : true;
        const dispatchWake = body.dispatchWake === true;

        if (!VALID_TARGETS.has(target)) {
          sendJson(res, 400, { error: 'Invalid target' });
          return;
        }
        if (!text) {
          sendJson(res, 400, { error: 'text is required' });
          return;
        }

        const result = store.appendUserMessage({ target, text, resetHops });
        const delivery =
          dispatchWake && options.onUserDispatch
            ? await dispatcher.dispatch(target, text)
            : undefined;
        if (resetHops && target !== 'both') {
          // The other agent gets no prompt, so a fresh hop budget is its cue to resume.
          await relayEngine.wakeForPending(target === 'claude' ? 'gemini' : 'claude');
        }
        broadcastSnapshot();
        if (delivery && !delivery.delivered) {
          sendJson(res, 502, {
            error: `Prompt not delivered to @${target}: ${delivery.reason ?? 'unknown reason'}`,
            delivery,
          });
          return;
        }
        sendJson(res, 200, { ...result, ...(delivery ? { delivery } : {}) });
        return;
      }

      if (method === 'POST' && pathname === '/messages/system') {
        const body = await readJsonBody(req);
        const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
        const msgBody = typeof body.body === 'string' ? body.body : summary;
        const to =
          body.to === 'claude' || body.to === 'gemini' || body.to === 'both'
            ? body.to
            : 'both';
        if (!summary) {
          sendJson(res, 400, { error: 'summary is required' });
          return;
        }
        const message = store.appendSystemNotice({ summary, body: msgBody, to });
        broadcastSnapshot();
        sendJson(res, 200, { message });
        return;
      }

      if (method === 'POST' && pathname === '/inbox') {
        const body = await readJsonBody(req);
        const agent = body.agent as AgentId;
        if (!VALID_AGENTS.has(agent)) {
          sendJson(res, 400, { error: 'Invalid agent' });
          return;
        }
        const unreadOnly =
          typeof body.unreadOnly === 'boolean' ? body.unreadOnly : false;
        const markRead =
          typeof body.markRead === 'boolean' ? body.markRead : true;
        const messages = store.readInbox({ agent, unreadOnly, markRead });
        if (markRead && messages.length > 0) {
          broadcastSnapshot();
        }
        sendJson(res, 200, { messages });
        return;
      }

      if (method === 'POST' && pathname === '/agents/status') {
        const body = await readJsonBody(req);
        const agent = body.agent as AgentId;
        const status = body.status as AgentRunStatus;
        const lastSummary =
          typeof body.lastSummary === 'string' ? body.lastSummary : undefined;

        if (!VALID_AGENTS.has(agent) || !VALID_STATUSES.has(status)) {
          sendJson(res, 400, { error: 'Invalid agent or status' });
          return;
        }
        const reason =
          typeof body.reason === 'string' ? body.reason.slice(0, 200) : undefined;
        // Late or repeated hooks must not overwrite a newer status.
        if (
          Array.isArray(body.onlyIf) &&
          !body.onlyIf.includes(store.getAgent(agent).status)
        ) {
          sendJson(res, 200, { agent: store.getAgent(agent) });
          return;
        }
        relayEngine.noteAgentActivity(agent);
        const updated = store.setAgentStatus(agent, status, lastSummary, reason);
        if (body.interrupted === true) relayEngine.hold(agent, 'interrupt');
        dispatcher.noteReport(agent);
        broadcastSnapshot();
        sendJson(res, 200, { agent: updated });
        return;
      }

      if (method === 'POST' && pathname === '/agents/claim') {
        const body = await readJsonBody(req);
        const agent = body.agent as AgentId;
        const files = Array.isArray(body.files)
          ? body.files.filter((x): x is string => typeof x === 'string')
          : null;
        const note = typeof body.note === 'string' ? body.note : undefined;

        if (!VALID_AGENTS.has(agent) || !files) {
          sendJson(res, 400, { error: 'Invalid agent or files array' });
          return;
        }
        const result = store.claimFiles(agent, files, note);
        broadcastSnapshot(true);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/relay/config') {
        const body = await readJsonBody(req);
        store.updateRelayConfig({
          enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
          maxHops: typeof body.maxHops === 'number' ? body.maxHops : undefined,
          resetHops:
            typeof body.resetHops === 'boolean' ? body.resetHops : undefined,
          conserveClaude:
            typeof body.conserveClaude === 'boolean'
              ? body.conserveClaude
              : undefined,
        });
        if (body.wakePending !== false) {
          await Promise.all([
            relayEngine.wakeForPending('claude'),
            relayEngine.wakeForPending('gemini'),
          ]);
        }
        broadcastSnapshot();
        sendJson(res, 200, { relay: store.getRelay() });
        return;
      }

      if (method === 'POST' && pathname === '/relay/poll-stop') {
        const body = await readJsonBody(req);
        const agent = body.agent as AgentId;
        if (!VALID_AGENTS.has(agent)) {
          sendJson(res, 400, { error: 'Invalid agent' });
          return;
        }
        let result: PollStopResult = { shouldContinue: false };
        if (dispatcher.hasQueued(agent)) {
          // The human's prompt goes first; peer messages follow at the end of that turn.
          relayEngine.noteAgentActivity(agent);
          store.setAgentStatus(agent, 'idle');
        } else {
          result = relayEngine.pollStop(agent);
        }
        dispatcher.noteReport(agent);
        broadcastSnapshot(true);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/board') {
        const body = await readJsonBody(req);
        const author = body.author as AgentId | 'user' | 'system';
        const kind = (body.kind as BoardItemKind | undefined) || undefined;
        const title =
          typeof body.title === 'string' ? body.title.trim() : undefined;
        const detail = typeof body.detail === 'string' ? body.detail : undefined;
        const status = body.status as BoardItemStatus | undefined;
        const id = typeof body.id === 'string' ? body.id : undefined;
        const files = Array.isArray(body.files)
          ? body.files.filter((x): x is string => typeof x === 'string')
          : undefined;
        const owner =
          body.owner === 'claude' ||
          body.owner === 'gemini' ||
          body.owner === 'both'
            ? body.owner
            : undefined;

        if (
          author !== 'claude' &&
          author !== 'gemini' &&
          author !== 'user' &&
          author !== 'system'
        ) {
          sendJson(res, 400, { error: 'Invalid author' });
          return;
        }
        if (kind && !VALID_BOARD_KINDS.has(kind)) {
          sendJson(res, 400, { error: 'Invalid board item kind' });
          return;
        }
        if (status && !VALID_BOARD_STATUSES.has(status)) {
          sendJson(res, 400, { error: 'Invalid board item status' });
          return;
        }
        if (!title && !id) {
          sendJson(res, 400, { error: 'title is required for new board item' });
          return;
        }

        const item = store.upsertBoardItem({
          id,
          author,
          kind,
          title,
          detail,
          status,
          files,
          owner,
        });
        if (!item) {
          sendJson(res, 404, {
            error: `No board item with id ${id}; a title is required to create one`,
          });
          return;
        }
        broadcastSnapshot();
        sendJson(res, 200, { item, board: store.getBoard() });
        return;
      }

      if (method === 'POST' && pathname === '/playbook') {
        const body = await readJsonBody(req);
        const playbook = body.playbook as 'split' | 'duel' | 'review' | 'baton';
        const arg = typeof body.arg === 'string' ? body.arg.trim() : '';
        if (
          playbook !== 'split' &&
          playbook !== 'duel' &&
          playbook !== 'review' &&
          playbook !== 'baton'
        ) {
          sendJson(res, 400, { error: 'Invalid playbook' });
          return;
        }
        if (!options.onPlaybookTrigger) {
          sendJson(res, 501, { error: 'Playbook handler not attached' });
          return;
        }
        const outcome = await options.onPlaybookTrigger({ playbook, arg });
        broadcastSnapshot(true);
        sendJson(res, 200, outcome);
        return;
      }

      sendJson(res, 404, { error: `Unknown route: ${method} ${pathname}` });
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, err instanceof BadRequestError ? 400 : 500, { error: message });
    }
  };

  const unixServer = http.createServer((req, res) => {
    void requestHandler(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    unixServer.once('error', reject);
    unixServer.listen(socketPath, () => {
      unixServer.removeListener('error', reject);
      try {
        fs.chmodSync(socketPath, 0o600);
      } catch {
        // ignore
      }
      resolve();
    });
  });

  let webServer: http.Server | undefined;
  let webUrl: string | undefined;

  if (options.enableWebPort !== undefined && options.enableWebPort !== false) {
    const port =
      typeof options.enableWebPort === 'number' ? options.enableWebPort : 0;
    webServer = http.createServer((req, res) => {
      const rejection = rejectUntrustedWebRequest(req);
      if (rejection) {
        sendJson(res, rejection.status, { error: rejection.error });
        return;
      }
      void requestHandler(req, res, true);
    });
    await new Promise<void>((resolve, reject) => {
      webServer!.once('error', reject);
      webServer!.listen(port, '127.0.0.1', () => {
        webServer!.removeListener('error', reject);
        const addr = webServer!.address();
        if (addr && typeof addr === 'object') {
          webUrl = `http://127.0.0.1:${addr.port}`;
          store.setWebUrl(webUrl);
          webAuth = new WebAuth(webUrl, store.sessionDir);
        }
        resolve();
      });
    });
  }

  void store.refreshRadar().then(() => broadcastSnapshot());
  dispatcher.startWatchdog(options.probeIntervalMs ?? 2_000);

  let closed = false;

  return {
    socketPath,
    sessionDir: store.sessionDir,
    webUrl,
    store,
    getSnapshot,
    broadcastSnapshot,
    dispatchPrompt: (target, text) => dispatcher.dispatch(target, text),
    createWebLoginUrl: () => webAuth?.createLogin().url,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      clearInterval(keepAliveTimer);
      dispatcher.dispose();
      relayEngine.dispose();
      for (const client of sseClients) {
        try {
          client.end('event: ended\ndata: {}\n\n');
        } catch {
          // ignore
        }
      }
      sseClients.clear();

      // One stalled connection must not keep the session alive.
      setTimeout(() => {
        webServer?.closeAllConnections();
        unixServer.closeAllConnections();
      }, 500).unref();
      if (webServer) {
        await new Promise<void>((resolve) => webServer!.close(() => resolve()));
      }
      await new Promise<void>((resolve) => unixServer.close(() => resolve()));
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // ignore
      }
    },
  };
}

export async function brokerRequest<T = unknown>(
  socketPath: string,
  method: 'GET' | 'POST',
  route: string,
  body?: unknown,
  timeoutMs = 3000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const payload =
      method === 'POST' ? JSON.stringify(body ?? {}) : undefined;

    const req = http.request(
      {
        socketPath,
        path: route,
        method,
        headers:
          payload !== undefined
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 500;
          try {
            const parsed = text ? (JSON.parse(text) as unknown) : {};
            if (status >= 400) {
              const errMsg =
                parsed &&
                typeof parsed === 'object' &&
                'error' in parsed &&
                typeof (parsed as { error?: unknown }).error === 'string'
                  ? (parsed as { error: string }).error
                  : `Broker HTTP ${status}`;
              reject(new BrokerHttpError(errMsg, status));
              return;
            }
            resolve(parsed as T);
          } catch (err) {
            reject(
              new Error(
                `Failed parsing broker response (${status}): ${
                  err instanceof Error ? err.message : String(err)
                }`,
              ),
            );
          }
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Broker request timed out after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      reject(err);
    });

    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}
