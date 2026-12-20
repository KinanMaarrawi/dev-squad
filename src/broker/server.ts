import fs from 'node:fs';
import http from 'node:http';
import { getBrokerSocketPath } from '../shared/paths.js';
import {
  type AgentId,
  type AgentRunStatus,
  type BoardItemKind,
  type BoardItemStatus,
  type DispatchTarget,
  type PeerMessageKind,
  type SessionSnapshot,
  type SquadLineup,
  type WakeHandler,
} from '../shared/protocol.js';
import { RelayEngine } from './relay.js';
import { SessionStateStore } from './state.js';

export type UserDispatchHandler = (req: {
  target: DispatchTarget;
  text: string;
}) => Promise<void>;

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
  onUserDispatch?: UserDispatchHandler;
  onPlaybookTrigger?: PlaybookTriggerHandler;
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
  close(): Promise<void>;
}

const VALID_AGENTS = new Set<AgentId>(['claude', 'gemini']);
const VALID_TARGETS = new Set<DispatchTarget>(['claude', 'gemini', 'both']);
const VALID_STATUSES = new Set<AgentRunStatus>([
  'starting',
  'idle',
  'busy',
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

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) {
      throw new Error('Request body exceeds 2MB limit');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object body');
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

  const relayEngine = new RelayEngine(store, options.onWakeAgent);
  const sseClients = new Set<http.ServerResponse>();

  const broadcastSnapshot = (refreshRadar = false): void => {
    if (sseClients.size === 0) return;
    const payload = JSON.stringify(store.getSnapshot({ refreshRadar }));
    const frame = `event: snapshot\ndata: ${payload}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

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
  ): Promise<void> => {
    const method = req.method || 'GET';
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = parsedUrl.pathname;

    try {
      if (method === 'GET' && (pathname === '/' || pathname === '/ui')) {
        const html = options.renderWebUi
          ? options.renderWebUi(store.getSnapshot({ refreshRadar: true }))
          : '<!doctype html><title>dev-squad</title><p>Web Mission Control renderer not attached.</p>';
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, { ok: true, sessionId: options.sessionId });
        return;
      }

      if (method === 'GET' && pathname === '/snapshot') {
        const refresh = parsedUrl.searchParams.get('radar') === '1';
        sendJson(res, 200, store.getSnapshot({ refreshRadar: refresh }));
        return;
      }

      if (method === 'GET' && pathname === '/radar') {
        sendJson(res, 200, { radar: store.getRadar(true) });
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
          `event: snapshot\ndata: ${JSON.stringify(store.getSnapshot())}\n\n`,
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
        sendJson(res, 200, result);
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
        if (dispatchWake && options.onUserDispatch) {
          await options.onUserDispatch({ target, text });
        }
        broadcastSnapshot();
        sendJson(res, 200, result);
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
        const updated = store.setAgentStatus(agent, status, lastSummary);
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
        const relay = store.updateRelayConfig({
          enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
          maxHops: typeof body.maxHops === 'number' ? body.maxHops : undefined,
          resetHops:
            typeof body.resetHops === 'boolean' ? body.resetHops : undefined,
          conserveClaude:
            typeof body.conserveClaude === 'boolean'
              ? body.conserveClaude
              : undefined,
        });
        broadcastSnapshot();
        sendJson(res, 200, { relay });
        return;
      }

      if (method === 'POST' && pathname === '/relay/poll-stop') {
        const body = await readJsonBody(req);
        const agent = body.agent as AgentId;
        if (!VALID_AGENTS.has(agent)) {
          sendJson(res, 400, { error: 'Invalid agent' });
          return;
        }
        const result = relayEngine.pollStop(agent);
        broadcastSnapshot(true);
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/board') {
        const body = await readJsonBody(req);
        const author = body.author as AgentId | 'user' | 'system';
        const kind = (body.kind as BoardItemKind) || 'task';
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        const detail = typeof body.detail === 'string' ? body.detail : '';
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
        if (!VALID_BOARD_KINDS.has(kind)) {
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
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: message });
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
      void requestHandler(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      webServer!.once('error', reject);
      webServer!.listen(port, '127.0.0.1', () => {
        webServer!.removeListener('error', reject);
        const addr = webServer!.address();
        if (addr && typeof addr === 'object') {
          webUrl = `http://127.0.0.1:${addr.port}`;
          store.setWebUrl(webUrl);
        }
        resolve();
      });
    });
  }

  let closed = false;

  return {
    socketPath,
    sessionDir: store.sessionDir,
    webUrl,
    store,
    getSnapshot: () => store.getSnapshot(),
    broadcastSnapshot,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      clearInterval(keepAliveTimer);
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();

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
              reject(new Error(errMsg));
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
