import type { AgentChatMessage, AgentToolCall, AgentToolSpec } from '../premium/deepseek.js';
import type { AgentActionProposal, AgentUiMessage } from './agentic-helper.js';
import { diagnosticText, redactEngineerText } from './engineer-privacy.js';

const MAX_MESSAGES = 60; // Premium wire contract, including system and current question
const MAX_BYTES = 48 * 1024;
const size = (messages: AgentChatMessage[]) => Buffer.byteLength(JSON.stringify(messages));

const rustOnly = new Set(['edit_rust_config', 'edit_rust_plugin_config', 'toggle_rust_plugin', 'remove_rust_plugin', 'wipe_rust_map']);
const minecraftOnly = new Set([
  'read_crash_reports', 'inspect_memory_advice', 'search_modrinth_mods', 'check_mod_updates',
  'edit_server_property', 'edit_server_properties_batch', 'set_minecraft_memory', 'install_modrinth_mod',
  'update_all_mods', 'manage_minecraft_player', 'remove_minecraft_mod',
]);

/** The schema prefix stays identical across questions about the same game. */
export function gameTools(all: AgentToolSpec[], game?: string) {
  const omit = game === 'rust' ? minecraftOnly : rustOnly;
  return all.filter(tool => !omit.has(tool.function.name));
}

/** Keep recent evidence at the end of log files as well as the type/key information at the start. */
export function excerpt(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const left = Math.floor(chars / 3);
  return `${text.slice(0, left)}\n[…excerpt…]\n${text.slice(-(chars - left))}`;
}

export interface PendingCall { call: AgentToolCall; proposal: AgentActionProposal }

/** Only the most recent, still-open proposal may need paired acknowledgements on a follow-up.
 * Never load these from disk, include raw config/command payloads or carry them between revisions. */
function acknowledge(pair: AgentChatMessage[], pending: PendingCall[]) {
  const safe = pending.filter(({ call, proposal }) => proposal.status === 'pending' &&
    !['run_console_command', 'edit_rust_plugin_config'].includes(call.function.name) &&
    call.function.arguments.length <= 800 && !diagnosticText(call.function.arguments).redacted);
  if (!safe.length || safe.length > 8) return;
  pair[1]!.tool_calls = safe.map(item => item.call);
  for (const { call, proposal } of safe) {
    pair.push({ role: 'tool', name: call.function.name, tool_call_id: call.id,
      content: JSON.stringify({ status: 'awaiting_user_approval', proposalId: proposal.id }) });
  }
}

function discussion(messages: AgentUiMessage[], pending: PendingCall[]): AgentChatMessage[][] {
  const recent: AgentChatMessage[][] = [];
  for (let i = messages.length - 2; i >= 0 && recent.length < 4; i -= 2) {
    const question = messages[i]!, answer = messages[i + 1]!;
    if (question.role !== 'user' || answer.role !== 'assistant') break;
    // Use the decision as it stands NOW, not the status the model originally saw.
    const decisions = answer.proposals?.map(p => `${p.title}: ${p.status}`).join('; ');
    const text = excerpt(answer.content, 1400) + (decisions ? `\n[Earlier decisions: ${excerpt(decisions, 500)}]` : '');
    const pair: AgentChatMessage[] = [{ role: 'user', content: excerpt(redactEngineerText(question.content), 1000) },
      { role: 'assistant', content: redactEngineerText(text) }];
    if (!recent.length && !answer.archived) acknowledge(pair, pending);
    if (size([...pair, ...recent.flat()]) > 12 * 1024) break;
    recent.unshift(pair);
  }
  return recent;
}

/** A single user question owns all its evidence. History is kept in the UI transcript, never in
 * another unbounded copy of provider messages. Back off in whole call / result batches so the
 * model cannot see a tool result without its call (or a duplicate reference without its source). */
export class EngineerTurn {
  private readonly recent: AgentChatMessage[][];
  private readonly batches: AgentChatMessage[][] = [];
  private readonly system: AgentChatMessage;
  private readonly question: AgentChatMessage;

  constructor(instructions: string, history: AgentUiMessage[], prompt: string, pending: PendingCall[] = []) {
    this.system = { role: 'system', content: instructions };
    this.recent = discussion(history, pending);
    this.question = { role: 'user', content: prompt };
  }

  record(batch: AgentChatMessage[]): void { this.batches.push(batch); }

  messages(): AgentChatMessage[] {
    const compose = (work = this.batches.flat()) => [this.system, ...this.recent.flat(), this.question, ...work];
    const fits = (messages: AgentChatMessage[]) => messages.length <= MAX_MESSAGES && size(messages) <= MAX_BYTES;
    while (this.recent.length && !fits(compose())) this.recent.shift();
    while (this.batches.length > 1 && !fits(compose())) this.batches.shift();
    const result = compose();
    if (fits(result)) return result;
    // A single large round: shorten evidence, never the question, arguments, id pairs or instructions.
    for (let limit = 8000; limit >= 125; limit = Math.floor(limit / 2)) {
      const clipped = compose((this.batches[0] ?? []).map(message => message.role === 'tool' && message.content
        ? { ...message, content: excerpt(message.content, limit) } : message));
      if (fits(clipped)) return clipped;
    }
    throw new Error('That inspection returned too much at once. Ask about one setting or symptom at a time.');
  }
}
