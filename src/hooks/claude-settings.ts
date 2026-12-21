interface HookCommand {
  type: 'command';
  command: string;
  async?: boolean;
}

interface HookGroup {
  matcher?: string;
  hooks: HookCommand[];
}

const WAITING_NOTIFICATIONS =
  'permission_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input|idle_prompt';

function supportsInterruptHook(version: string | undefined): boolean {
  const match = version?.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number) as [number, number, number];
  if (major !== 2) return major > 2;
  if (minor !== 1) return minor > 1;
  return patch >= 335;
}

/**
 * Settings that let Claude Code report its status to the broker. `claudeVersion` is the output of
 * `claude --version`; without it, interrupts are noticed by the broker's pane watchdog instead.
 */
export function buildClaudeHookSettings(
  hookCmdBase: string,
  claudeVersion?: string,
): { hooks: Record<string, HookGroup[]> } {
  const on = (event: string, extra: { matcher?: string; async?: boolean } = {}): HookGroup[] => [
    {
      ...(extra.matcher ? { matcher: extra.matcher } : {}),
      hooks: [
        {
          type: 'command',
          command: `${hookCmdBase} --event ${event}`,
          ...(extra.async ? { async: true } : {}),
        },
      ],
    },
  ];
  return {
    hooks: {
      SessionStart: on('SessionStart'),
      UserPromptSubmit: on('UserPromptSubmit'),
      PermissionRequest: on('PermissionRequest'),
      Notification: on('Notification', { matcher: WAITING_NOTIFICATIONS }),
      // Runs after every tool call, so it must not slow Claude down.
      PostToolUse: on('PostToolUse', { async: true }),
      PostToolUseFailure: on('PostToolUseFailure', { async: true }),
      Stop: on('Stop'),
      StopFailure: on('StopFailure'),
      SessionEnd: on('SessionEnd'),
      ...(supportsInterruptHook(claudeVersion) ? { Interrupt: on('Interrupt') } : {}),
    },
  };
}
