/**
 * A session transcript built by hand, in the event shape `checkSession` expects (change:
 * gate-releases-on-agent-outcomes, group 2).
 *
 * It stands in for the client where no paid session may start: the dry run, and tests with an
 * injected runner. It is NOT evidence of what a real client emits. The shape comes from Claude
 * Code's documentation; the first real run confirms or corrects it.
 */
import type { Arm } from './isolation.js';

export interface SyntheticSession {
  arm: Arm;
  answer?: string;
  /** Tool calls the session made, in order. */
  toolUses?: Array<{ name: string; input: Record<string, unknown> }>;
  numTurns?: number;
  durationMs?: number;
  costUsd?: number;
  /** Extra fields for the init event, or a replacement for one of its lists. */
  init?: Record<string, unknown>;
  /** Events added after the init event (a hook event, a system notice). */
  extraEvents?: Array<Record<string, unknown>>;
  /** Leave out the hook events an arm WITH OpenLore normally has. */
  noHookEvents?: boolean;
}

const BUILT_IN_TOOLS = ['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write'];
const OPENLORE_TOOLS = ['mcp__openlore__orient', 'mcp__openlore__search_code', 'mcp__openlore__verify_claim'];

/** The `stream-json` text of one session: an init event, hook events (WITH only), the turns, the result. */
export function syntheticTranscript(session: SyntheticSession): string {
  const withArm = session.arm === 'with';
  const events: Array<Record<string, unknown>> = [{
    type: 'system',
    subtype: 'init',
    cwd: '/synthetic',
    tools: withArm ? [...BUILT_IN_TOOLS, ...OPENLORE_TOOLS] : BUILT_IN_TOOLS,
    mcp_servers: withArm ? [{ name: 'openlore', status: 'connected' }] : [],
    slash_commands: ['clear', 'compact'],
    skills: [],
    plugins: [],
    ...session.init,
  }];
  if (withArm && !session.noHookEvents) {
    events.push({ type: 'system', subtype: 'hook_response', hook_event: 'SessionStart', hook_name: 'SessionStart:startup', exit_code: 0 });
  }
  events.push(...(session.extraEvents ?? []));
  (session.toolUses ?? []).forEach((use, i) => {
    const id = `toolu_${i}`;
    events.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: use.name, input: use.input }] } });
    events.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
  });
  const answer = session.answer ?? 'Done.';
  events.push({ type: 'assistant', message: { content: [{ type: 'text', text: answer }] } });
  events.push({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: answer,
    num_turns: session.numTurns ?? 1 + (session.toolUses?.length ?? 0),
    duration_ms: session.durationMs ?? 1000,
    total_cost_usd: session.costUsd ?? 0.01,
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  });
  return events.map(e => JSON.stringify(e)).join('\n') + '\n';
}
