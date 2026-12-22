import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrokerHttpError, brokerRequest } from '../broker/server.js';
import { resolveActiveSession } from '../shared/paths.js';
import {
  type AgentId,
  type AgentRunStatus,
  type AgentState,
  type BoardItem,
  type BoardItemKind,
  type BoardItemStatus,
  type GitRadarSnapshot,
  type PeerMessage,
  type PeerMessageKind,
  type RelayState,
  type SessionSnapshot,
} from '../shared/protocol.js';
import { JsonRpcStdioTransport, type JsonRpcRequest } from './jsonrpc.js';

export interface McpServerOptions {
  agent?: AgentId;
  socketPath?: string;
  sessionId?: string;
  workspaceRoot?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

const MCP_TOOLS = [
  {
    name: 'peer_send',
    description:
      'Send a structured direct message to your peer agent in the active dev-squad session. Automatically wakes an idle peer or delivers on turn completion if busy (within hop guardrails).',
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          enum: ['claude', 'gemini'],
          description:
            'Target peer slot ("claude" or "gemini"). Defaults to the opposite of your slot.',
        },
        kind: {
          type: 'string',
          enum: [
            'handoff',
            'question',
            'review_request',
            'review_result',
            'status',
          ],
          description: 'Semantic category of peer message.',
        },
        summary: {
          type: 'string',
          description: 'Short 1-line headline shown in the Cockpit feed.',
        },
        body: {
          type: 'string',
          description: 'Detailed structured message, API contract, or findings.',
        },
        filesChanged: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of relative file paths created or modified.',
        },
      },
      required: ['kind', 'summary', 'body'],
    },
  },
  {
    name: 'peer_inbox',
    description:
      'Read messages sent to you (or @both) from your peer agent, the user, or playbooks. Returns only unread messages unless unreadOnly is false.',
    inputSchema: {
      type: 'object',
      properties: {
        unreadOnly: {
          type: 'boolean',
          description: 'Defaults to true. Pass false to re-read the full message history.',
        },
      },
    },
  },
  {
    name: 'peer_status',
    description:
      'Inspect live status of both squad agents, claimed file scopes, auto-relay hop count, and open Blackboard items.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'claim_scope',
    description:
      'Declare the files or directory prefixes you own before editing. Detects scope overlap against your peer and powers the Live Git Collision Radar.',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Relative file paths or directory prefixes (e.g., ["src/broker", "tests/core.test.ts"]).',
        },
        note: {
          type: 'string',
          description: 'Brief note describing what you are building in this scope.',
        },
      },
      required: ['files'],
    },
  },
  {
    name: 'squad_board',
    description:
      'Read or post shared contracts, tasks, architectural decisions, or adversarial duel findings on the live Squad Blackboard (keeps zero tracking markdown files in the target repo).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'upsert'],
          description: '"list" reads all items; "upsert" creates or updates an item.',
        },
        id: {
          type: 'string',
          description: 'Existing item ID to update (omit to create a new item).',
        },
        kind: {
          type: 'string',
          enum: ['contract', 'task', 'finding', 'decision', 'baton'],
          description: 'Category of blackboard item.',
        },
        title: {
          type: 'string',
          description: 'Short title for the contract, task, or finding.',
        },
        detail: {
          type: 'string',
          description: 'Type signature, schema contract, acceptance criteria, or finding details.',
        },
        status: {
          type: 'string',
          enum: ['open', 'agreed', 'done', 'blocked'],
          description: 'Lifecycle status of the item.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Related files.',
        },
        owner: {
          type: 'string',
          enum: ['claude', 'gemini', 'both'],
          description: 'Assigned owner.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'git_radar',
    description:
      'Scan live git working tree changes against both agents’ claimed file scopes to spot undeclared edits or edit collisions before conflicts happen.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

function inferCallerAgent(explicit?: AgentId): AgentId {
  if (explicit === 'claude' || explicit === 'gemini') return explicit;
  const envAgent = process.env.DEV_SQUAD_AGENT;
  if (envAgent === 'claude' || envAgent === 'gemini') return envAgent;
  return 'gemini';
}

function textResult(text: string, isError = false): {
  content: Array<{ type: 'text'; text: string }>;
  isError: boolean;
} {
  return {
    content: [{ type: 'text', text }],
    isError,
  };
}

function readServerVersion(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../../../package.json', '../../package.json']) {
    try {
      const pkg = JSON.parse(
        fs.readFileSync(path.resolve(here, rel), 'utf8'),
      ) as { version?: unknown };
      if (typeof pkg.version === 'string' && pkg.version) return pkg.version;
    } catch {
      // try next candidate
    }
  }
  return 'unknown';
}

export async function runMcpStdioServer(
  opts: McpServerOptions = {},
): Promise<void> {
  const callerAgent = inferCallerAgent(opts.agent);
  const transport = new JsonRpcStdioTransport(
    opts.input ?? process.stdin,
    opts.output ?? process.stdout,
  );

  const resolveSocket = (): string | null => {
    const resolved = resolveActiveSession({
      sessionId: opts.sessionId,
      socketPath: opts.socketPath,
      workspaceRoot: opts.workspaceRoot,
    });
    return resolved?.socketPath ?? null;
  };

  const handleToolCall = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError: boolean }> => {
    const socketPath = resolveSocket();
    if (!socketPath) {
      return textResult('Not running inside an active dev-squad session.', false);
    }

    try {
      if (name === 'peer_send') {
        const defaultTarget: AgentId =
          callerAgent === 'claude' ? 'gemini' : 'claude';
        const to: AgentId =
          args.to === 'claude' || args.to === 'gemini' ? args.to : defaultTarget;
        const kind = (args.kind as PeerMessageKind) || 'status';
        const summary = typeof args.summary === 'string' ? args.summary : '';
        const body = typeof args.body === 'string' ? args.body : '';
        const filesChanged = Array.isArray(args.filesChanged)
          ? args.filesChanged.filter((x): x is string => typeof x === 'string')
          : undefined;

        const resp = await brokerRequest<{
          message: PeerMessage;
          wakeTriggered: boolean;
          relay: RelayState;
          peerStatus?: AgentRunStatus;
        }>(socketPath, 'POST', '/messages/peer', {
          from: callerAgent,
          to,
          kind,
          summary,
          body,
          filesChanged,
        });

        const deliveryNote = resp.wakeTriggered
          ? `Peer "${to}" was idle and has been woken automatically (hop ${resp.relay.hopCount}/${resp.relay.maxHops}).`
          : !resp.relay.enabled
            ? `Queued in "${to}" inbox (auto-relay is paused; delivered once the operator resumes it).`
            : resp.relay.pausedReason === 'quota_shield_active'
              ? `Queued in "${to}" inbox (Quota-Shield active: non-review messages do not auto-wake Claude).`
              : resp.relay.pausedReason === 'hop_limit_reached'
                ? `Queued in "${to}" inbox (auto-relay hop cap ${resp.relay.hopCount}/${resp.relay.maxHops} reached).`
                : resp.peerStatus === 'waiting'
                  ? `Queued in "${to}" inbox (it is waiting for the human to answer a dialog).`
                  : resp.peerStatus === 'limited' || resp.peerStatus === 'offline'
                    ? `Queued in "${to}" inbox (it is ${resp.peerStatus} and will not read this soon; carry on without it).`
                : `Queued in "${to}" inbox (will auto-deliver when peer completes current turn or checks peer_inbox).`;

        return textResult(
          JSON.stringify(
            {
              sent: true,
              messageId: resp.message.id,
              to,
              kind,
              deliveryNote,
              relay: resp.relay,
            },
            null,
            2,
          ),
        );
      }

      if (name === 'peer_inbox') {
        const unreadOnly =
          typeof args.unreadOnly === 'boolean' ? args.unreadOnly : true;
        const resp = await brokerRequest<{ messages: PeerMessage[] }>(
          socketPath,
          'POST',
          '/inbox',
          {
            agent: callerAgent,
            unreadOnly,
            markRead: true,
          },
        );

        if (resp.messages.length === 0) {
          return textResult(
            unreadOnly
              ? 'Inbox: no unread messages.'
              : 'Inbox: no messages yet.',
          );
        }

        return textResult(JSON.stringify({ messages: resp.messages }, null, 2));
      }

      if (name === 'peer_status') {
        const snapshot = await brokerRequest<SessionSnapshot>(
          socketPath,
          'GET',
          '/snapshot?radar=1',
        );
        return textResult(
          JSON.stringify(
            {
              sessionId: snapshot.sessionId,
              lineup: snapshot.lineup,
              you: callerAgent,
              agents: snapshot.agents,
              relay: snapshot.relay,
              openBoardItems: snapshot.board.filter((b) => b.status !== 'done'),
              claimConflicts: snapshot.radar?.claimConflicts ?? [],
            },
            null,
            2,
          ),
        );
      }

      if (name === 'claim_scope') {
        const files = Array.isArray(args.files)
          ? args.files.filter((x): x is string => typeof x === 'string')
          : [];
        const note = typeof args.note === 'string' ? args.note : undefined;

        const resp = await brokerRequest<{
          agent: AgentState;
          conflicts: string[];
        }>(socketPath, 'POST', '/agents/claim', {
          agent: callerAgent,
          files,
          note,
        });

        const warning =
          resp.conflicts.length > 0
            ? `WARNING: Scope conflict detected with peer on: ${resp.conflicts.join(', ')}. Coordinate via peer_send before editing!`
            : 'Scope claimed cleanly with zero peer conflicts.';

        return textResult(
          JSON.stringify(
            {
              claimedFiles: resp.agent.claimedFiles,
              claimNote: resp.agent.claimNote,
              conflicts: resp.conflicts,
              status: warning,
            },
            null,
            2,
          ),
        );
      }

      if (name === 'squad_board') {
        const action = args.action === 'upsert' ? 'upsert' : 'list';
        if (action === 'list') {
          const resp = await brokerRequest<{ items: BoardItem[] }>(
            socketPath,
            'GET',
            '/board',
          );
          return textResult(JSON.stringify({ board: resp.items }, null, 2));
        }

        const resp = await brokerRequest<{
          item: BoardItem;
          board: BoardItem[];
        }>(socketPath, 'POST', '/board', {
          id: typeof args.id === 'string' ? args.id : undefined,
          author: callerAgent,
          // Omitted fields stay undefined so an update keeps the existing values.
          kind: args.kind as BoardItemKind | undefined,
          title: typeof args.title === 'string' ? args.title : undefined,
          detail: typeof args.detail === 'string' ? args.detail : undefined,
          status: args.status as BoardItemStatus | undefined,
          files: Array.isArray(args.files)
            ? args.files.filter((x): x is string => typeof x === 'string')
            : undefined,
          owner:
            args.owner === 'claude' ||
            args.owner === 'gemini' ||
            args.owner === 'both'
              ? args.owner
              : undefined,
        });
        return textResult(
          JSON.stringify({ updated: resp.item, totalItems: resp.board.length }, null, 2),
        );
      }

      if (name === 'git_radar') {
        const resp = await brokerRequest<{ radar: GitRadarSnapshot }>(
          socketPath,
          'GET',
          '/radar',
        );
        return textResult(JSON.stringify(resp.radar, null, 2));
      }

      return textResult(`Unknown tool: ${name}`, true);
    } catch (err) {
      if (err instanceof BrokerHttpError && err.status < 500) {
        return textResult(`Request rejected: ${err.message}`, true);
      }
      return textResult(
        `dev-squad broker unavailable (${err instanceof Error ? err.message : String(err)}). Continuing standalone.`,
        false,
      );
    }
  };

  transport.onMessage(async (req: JsonRpcRequest) => {
    const { id, method, params } = req;

    // Notifications have no id and must not receive a response
    if (id === undefined) {
      return;
    }

    if (method === 'initialize') {
      const requestedVersion =
        params && typeof params.protocolVersion === 'string'
          ? params.protocolVersion
          : '2024-11-05';
      const negotiated =
        requestedVersion === '2025-03-26' || requestedVersion === '2024-11-05'
          ? requestedVersion
          : '2024-11-05';

      transport.send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'dev-squad',
            version: readServerVersion(),
          },
        },
      });
      return;
    }

    if (method === 'ping') {
      transport.send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      transport.send({
        jsonrpc: '2.0',
        id,
        result: {
          tools: MCP_TOOLS,
        },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName =
        params && typeof params.name === 'string' ? params.name : '';
      const toolArgs =
        params &&
        params.arguments &&
        typeof params.arguments === 'object' &&
        !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      const result = await handleToolCall(toolName, toolArgs);
      transport.send({
        jsonrpc: '2.0',
        id,
        result,
      });
      return;
    }

    transport.send({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    });
  });

  await new Promise<void>((resolve) => {
    transport.onClose(() => resolve());
    transport.start();
  });
}

function parseCliAgentArg(argv: string[]): AgentId | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--agent' && (argv[i + 1] === 'claude' || argv[i + 1] === 'gemini')) {
      return argv[i + 1] as AgentId;
    }
  }
  return undefined;
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const argPath = fs.realpathSync(process.argv[1]);
    return selfPath === argPath;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const cliAgent = parseCliAgentArg(process.argv.slice(2));
  void runMcpStdioServer({ agent: cliAgent });
}
