import { randomUUID } from 'node:crypto';
import { freemem } from 'node:os';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { SeedHostApplication } from './application.js';
import type { AiBudgetQuotaView, PremiumClient } from './premium-client.js';
import type { AgentChatMessage, AgentToolCall, AgentToolSpec } from '../premium/deepseek.js';
import { listCrashReports, readCrashReport } from './crash-reports.js';
import { readRustConfig, readRustServerCfgRaw, redactRustConfigForUi, sanitizeRustLogLine } from './rust-config.js';
import { listRustPlugins, readRustPluginConfig } from './rust-plugins.js';
import { patchServerProperties } from './server-properties.js';
import { adviseMemory } from './memory-advice.js';

export type AgentActionRisk = 'safe' | 'moderate' | 'destructive';
export type AgentProposalStatus = 'pending' | 'applied' | 'rejected' | 'failed';

export interface AgentActionProposal {
  id: string;
  serverId: string;
  tool: string;
  title: string;
  summary: string;
  reason: string;
  risk: AgentActionRisk;
  requiresStoppedServer: boolean;
  diffPreview: string;
  args: Record<string, unknown>;
  status: AgentProposalStatus;
  resultMessage: string | null;
  createdAt: number;
}

export interface AgentToolTraceEntry {
  tool: string;
  summary: string;
  ok: boolean;
}

export interface AgentUiMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  model?: string;
  toolTrace?: AgentToolTraceEntry[];
  proposals?: AgentActionProposal[];
  timestamp: number;
}

export type AgentQuotaView = AiBudgetQuotaView;

const READ_ONLY_TOOLS = new Set([
  'read_server_summary',
  'read_latest_logs',
  'read_crash_reports',
  'list_mods_or_plugins',
  'read_config_file',
  'inspect_memory_advice',
  'inspect_performance_and_backups',
  'search_modrinth_mods',
  'check_mod_updates',
]);

const SAFE_AUTO_APPROVE_TOOLS = new Set([
  'edit_server_property',
  'edit_server_properties_batch',
  'set_minecraft_memory',
  'edit_rust_config',
  'edit_rust_plugin_config',
  'create_backup_snapshot',
]);

const DESTRUCTIVE_TOOLS = new Set([
  'remove_minecraft_mod',
  'remove_rust_plugin',
  'wipe_rust_map',
]);

const REQUIRES_STOPPED_TOOLS = new Set([
  'edit_server_property',
  'edit_server_properties_batch',
  'set_minecraft_memory',
  'edit_rust_config',
  'remove_minecraft_mod',
  'install_modrinth_mod',
  'update_all_mods',
  'create_backup_snapshot',
  'wipe_rust_map',
]);

const TOOL_TRACE_LABELS: Record<string, string> = {
  read_server_summary: 'Checked server status',
  read_latest_logs: 'Read latest console logs',
  read_crash_reports: 'Analyzed crash reports',
  list_mods_or_plugins: 'Checked installed mods & plugins',
  read_config_file: 'Read configuration file',
  inspect_memory_advice: 'Analyzed PC & server RAM',
  inspect_performance_and_backups: 'Checked performance & backups',
  search_modrinth_mods: 'Searched Modrinth catalog',
  check_mod_updates: 'Checked for mod updates',
};

const SYSTEM_PROMPT = [
  'You are SeedHost Agentic Server Engineer, an expert, friendly Minecraft & Rust specialist running on DeepSeek V4.1 Flash inside SeedHost.',
  'You help players and hosts diagnose crashes, fix lag, tune RAM, find and install compatible Modrinth mods/plugins, manage players (whitelist/op/ban), configure Rust & Oxide servers, and keep backups healthy.',
  'Guidelines:',
  '1. Always verify real evidence using read-only tools before diagnosing a problem (read_latest_logs, read_crash_reports, list_mods_or_plugins, read_config_file, inspect_memory_advice, inspect_performance_and_backups, search_modrinth_mods, check_mod_updates).',
  '2. Never invent file paths, mod IDs, or log errors you did not observe.',
  '3. Take concrete action when helpful! Prefer edit_server_properties_batch when tuning multiple Minecraft settings at once, set_minecraft_memory for RAM upgrades, search_modrinth_mods + install_modrinth_mod when recommending/installing mods, manage_minecraft_player for OP/whitelist/ban, and edit_rust_config / edit_rust_plugin_config / toggle_rust_plugin for Rust. SeedHost shows every change as a safe 1-click approval card with an automatic backup first.',
  '4. Write clearly in plain English with short bullet points and bold highlights so non-technical hosts immediately understand what went wrong and what the proposed fix will do.',
].join('\n');

export const AGENT_TOOL_SPECS: AgentToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'read_server_summary',
      description: 'Read active server status, game type (minecraft or rust), version/loader or Rust map settings, state, port, JVM args, and recent crash diagnosis.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_latest_logs',
      description: 'Read the most recent lines from the active server console buffer and latest.log (scrubbed of secrets).',
      parameters: {
        type: 'object',
        properties: { lines: { type: 'integer', minimum: 10, maximum: 200, description: 'Number of tail lines to read (default 80).' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_crash_reports',
      description: 'List recent Minecraft crash reports and read the newest crash report excerpt.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_mods_or_plugins',
      description: 'List installed Minecraft mods/plugins (and preflight issues) OR installed Rust Oxide plugins.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_config_file',
      description: 'Read a bounded configuration file on the active server (e.g. server.properties, seedhost-rust.json, server.cfg, bukkit.yml, spigot.yml, ops.json, whitelist.json, or oxide/config/<Plugin>.json).',
      parameters: {
        type: 'object',
        properties: {
          filename: { type: 'string', description: 'Config file name (e.g. server.properties, server.cfg, seedhost-rust.json, or oxide/config/GatherRate.json).' },
        },
        required: ['filename'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_memory_advice',
      description: 'Inspect host PC total/free RAM, current JVM heap, and recommended Minecraft JVM heap allocation.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_performance_and_backups',
      description: 'Inspect live server CPU/RAM/uptime/player counts (when running) plus recent local backup snapshots.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_modrinth_mods',
      description: 'Search Modrinth for Minecraft mods or plugins compatible with the active server loader and version (e.g. query="lithium" or "performance").',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search keywords, e.g. "lithium", "ferritecore", "chunky", "spark".' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_mod_updates',
      description: 'Check all installed Minecraft mods/plugins for compatible newer versions on Modrinth.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_server_property',
      description: 'Propose changing a single key in Minecraft server.properties (backs up automatically first).',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'server.properties key (e.g. view-distance, simulation-distance, max-players, difficulty, pvp, allow-flight).' },
          value: { type: 'string', description: 'New value as a string.' },
          reason: { type: 'string', description: 'Plain-English reason for the change.' },
        },
        required: ['key', 'value', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_server_properties_batch',
      description: 'Propose updating multiple Minecraft server.properties keys together in a single backed-up change (great for lag/performance tuning).',
      parameters: {
        type: 'object',
        properties: {
          changes: { type: 'object', description: 'Key-value map of server.properties edits, e.g. {"view-distance":"8","simulation-distance":"6"}.' },
          reason: { type: 'string', description: 'Plain-English summary of why these settings help.' },
        },
        required: ['changes', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_minecraft_memory',
      description: 'Propose updating the Minecraft server RAM allocation in MiB (e.g. 4096 for 4 GB, 6144 for 6 GB).',
      parameters: {
        type: 'object',
        properties: {
          memoryMiB: { type: 'integer', minimum: 1024, maximum: 65536, description: 'New heap size in MiB (multiple of 512, e.g. 4096 = 4 GB).' },
          reason: { type: 'string', description: 'Plain-English reason for this RAM change.' },
        },
        required: ['memoryMiB', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'install_modrinth_mod',
      description: 'Propose installing a verified compatible Modrinth mod or plugin (plus required dependencies) discovered via search_modrinth_mods.',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: 'Exact Modrinth projectId or slug returned by search_modrinth_mods.' },
          title: { type: 'string', description: 'Human-readable mod title for the approval card.' },
          reason: { type: 'string', description: 'Plain-English explanation of what this mod improves.' },
        },
        required: ['projectId', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_all_mods',
      description: 'Propose backing up the world and updating all outdated Minecraft mods/plugins found by check_mod_updates.',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string' },
        },
        required: ['reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_minecraft_player',
      description: 'Propose whitelisting, unwhitelisting, banning, pardoning, kicking, or granting/revoking OP for a Minecraft player (works online or offline).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['whitelist-add', 'whitelist-remove', 'op', 'deop', 'kick', 'ban', 'pardon'] },
          playerName: { type: 'string', description: 'Minecraft username (1–16 letters, numbers, or underscores).' },
          reason: { type: 'string' },
        },
        required: ['action', 'playerName', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_backup_snapshot',
      description: 'Propose creating an immediate verified local backup snapshot of the active server.',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string' },
        },
        required: ['reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_rust_config',
      description: 'Propose updating validated settings on a Rust server (hostname, maxPlayers, worldSize, seed, saveInterval, tickrate, pve, tags, description).',
      parameters: {
        type: 'object',
        properties: {
          patch: { type: 'object', description: 'Subset of RustServerConfig fields to change.' },
          reason: { type: 'string', description: 'Plain-English reason for the change.' },
        },
        required: ['patch', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_rust_plugin_config',
      description: 'Propose updating an Oxide plugin JSON config file in oxide/config/<PluginName>.json.',
      parameters: {
        type: 'object',
        properties: {
          pluginName: { type: 'string' },
          jsonContent: { type: 'string', description: 'Valid JSON text.' },
          reason: { type: 'string' },
        },
        required: ['pluginName', 'jsonContent', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'toggle_rust_plugin',
      description: 'Propose enabling or disabling a Rust Oxide .cs plugin.',
      parameters: {
        type: 'object',
        properties: {
          pluginName: { type: 'string' },
          enabled: { type: 'boolean' },
          reason: { type: 'string' },
        },
        required: ['pluginName', 'enabled', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remove_minecraft_mod',
      description: 'Propose removing a crashing or incompatible Minecraft server mod (takes safety backup first; always requires user confirmation).',
      parameters: {
        type: 'object',
        properties: {
          filename: { type: 'string', description: 'Exact mod .jar filename in mods/ or plugins/.' },
          reason: { type: 'string' },
        },
        required: ['filename', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remove_rust_plugin',
      description: 'Propose permanently removing a Rust Oxide .cs plugin (always requires user confirmation).',
      parameters: {
        type: 'object',
        properties: {
          pluginName: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['pluginName', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_console_command',
      description: 'Propose sending a single diagnostic or administrative command to the currently running Minecraft or Rust WebRCON console.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['command', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'restart_server',
      description: 'Propose cleanly stopping and restarting the active server to apply pending changes.',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string' },
        },
        required: ['reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'wipe_rust_map',
      description: 'Propose wiping a stopped Rust server (map wipe keeping blueprints, or full wipe; takes an automatic pre-wipe backup and always requires confirmation).',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['map', 'full'] },
          seed: { type: 'integer', description: 'Optional specific new seed.' },
          reason: { type: 'string' },
        },
        required: ['mode', 'reason'],
      },
    },
  },
];

const BLOCKED_PROPERTY_KEYS = new Set(['server-ip', 'rcon.password', 'rcon.port', 'enable-rcon', 'level-name']);

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function parseCurrentXmxMiB(args: string[] | undefined): number | null {
  if (!Array.isArray(args)) return null;
  for (const a of args) {
    const m = /^-Xmx(\d+)([mg])$/i.exec(a);
    if (m) return m[2]!.toLowerCase() === 'g' ? Number(m[1]) * 1024 : Number(m[1]);
  }
  return null;
}

/**
 * DeepSeek V4.1 Flash Personal Agentic Server Engineer controller.
 * - Auto-injects compact live server context so replies are faster and use fewer tokens.
 * - Executes read-only diagnostic tools automatically across up to 6 turns.
 * - Converts mutating tool calls into approval-first proposals with diff previews, pre-edit backups,
 *   and seamless stop-apply-restart when editing a running server.
 */
/** The Premium server takes at most 60 messages, the instructions included. */
const MAX_SENT_MESSAGES = 58;

/**
 * What of a chat is sent: the instructions, then as many of the newest questions as fit, each with everything it led
 * to. The API refuses a tool result without its call, so a question is never cut open; one that is too long by itself
 * loses its oldest checks, each whole.
 */
function messagesToSend(conversation: readonly AgentChatMessage[]): AgentChatMessage[] {
  const [system, ...rest] = conversation as [AgentChatMessage, ...AgentChatMessage[]];
  let from = rest.length;
  for (let i = rest.length - 1; i >= 0; i--) {
    if (rest[i]!.role !== 'user') continue;
    if (from < rest.length && rest.length - i > MAX_SENT_MESSAGES) break;
    from = i;
  }
  const [question, ...work] = rest.slice(from);
  while (work.length > MAX_SENT_MESSAGES) {
    const next = work.findIndex((message, i) => i > 0 && message.role !== 'tool');
    if (next < 0) break;
    work.splice(0, next);
  }
  return [system, ...(question ? [question] : []), ...work];
}

export class AgenticHelper {
  private readonly conversation: AgentChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }];
  private readonly uiMessages: AgentUiMessage[] = [];
  private readonly proposals = new Map<string, AgentActionProposal>();
  private autoApproveSafe = false;
  private latestQuota: AgentQuotaView | null = null;

  constructor(
    private readonly app: SeedHostApplication,
    private readonly premium: PremiumClient,
  ) {}

  getState() {
    return {
      autoApproveSafeFixes: this.autoApproveSafe,
      quota: this.latestQuota,
      messages: [...this.uiMessages],
      pendingProposals: [...this.proposals.values()].filter((p) => p.status === 'pending'),
    };
  }

  setAutoApproveSafeFixes(enabled: boolean): { autoApproveSafeFixes: boolean } {
    this.autoApproveSafe = Boolean(enabled);
    return { autoApproveSafeFixes: this.autoApproveSafe };
  }

  resetConversation(): void {
    this.conversation.length = 1; // keep system prompt
    this.uiMessages.length = 0;
    this.proposals.clear();
  }

  private async buildLiveContextHeader(): Promise<string> {
    try {
      const state = await this.app.getState();
      const s = state.server;
      if (!s) return '[Active server: none selected yet]';
      const bits: string[] = [
        `name="${s.name}"`,
        `game=${s.game ?? 'minecraft'}`,
        `state=${s.state}`,
        `port=${s.playerPort ?? 'default'}`,
        `hostRAM=${state.system?.totalMemoryMiB ?? '?'}MiB`,
      ];
      if (s.game === 'rust') {
        bits.push(`mode=${s.rust?.config?.modFramework ?? 'vanilla'}`);
        bits.push(`plugins=${s.rust?.pluginCount ?? 0}`);
      } else {
        if (s.modTarget?.loader) bits.push(`loader=${s.modTarget.loader}`);
        if (s.modTarget?.gameVersion) bits.push(`mc=${s.modTarget.gameVersion}`);
        const xmx = parseCurrentXmxMiB(s.profile?.args);
        if (xmx) bits.push(`heap=${xmx}MiB`);
        bits.push(`mods=${s.mods?.server?.length ?? 0}`);
      }
      if (s.lastCrash?.headline) bits.push(`lastCrash="${s.lastCrash.headline.slice(0, 120)}"`);
      return `[Live Server Context: ${bits.join(', ')}]`;
    } catch {
      return '';
    }
  }

  async sendUserMessage(rawPrompt: string): Promise<{
    reply: AgentUiMessage;
    quota: AgentQuotaView | null;
    autoApproveSafeFixes: boolean;
  }> {
    const prompt = String(rawPrompt ?? '').trim();
    if (!prompt || prompt.length > 4000) {
      throw new Error('Enter a message between 1 and 4000 characters');
    }

    const userMsg: AgentUiMessage = {
      id: randomUUID(),
      role: 'user',
      content: prompt,
      timestamp: Date.now(),
    };
    this.uiMessages.push(userMsg);

    const contextHeader = await this.buildLiveContextHeader();
    this.conversation.push({
      role: 'user',
      content: contextHeader ? `${contextHeader}\n${prompt}` : prompt,
    });

    const trace: AgentToolTraceEntry[] = [];
    const createdProposals: AgentActionProposal[] = [];
    let finalContent = '';
    let finalModel = 'deepseek-flash';

    // Up to 6 agent turns: read-only diagnostics run automatically; mutating calls stage safe approval cards.
    for (let step = 0; step < 6; step++) {
      const response = await this.premium.chatAgent({
        messages: messagesToSend(this.conversation),
        tools: AGENT_TOOL_SPECS,
        countTurn: step === 0,
      });
      finalModel = response.model;
      this.latestQuota = response.quota;

      const assistantEntry: AgentChatMessage = {
        role: 'assistant',
        content: response.content,
        ...(response.toolCalls.length ? { tool_calls: response.toolCalls } : {}),
      };
      this.conversation.push(assistantEntry);
      if (response.content) finalContent = response.content;

      if (!response.toolCalls.length) break;

      const readOnlyCalls: AgentToolCall[] = [];
      const mutationCalls: AgentToolCall[] = [];
      for (const call of response.toolCalls) {
        if (READ_ONLY_TOOLS.has(call.function.name)) readOnlyCalls.push(call);
        else mutationCalls.push(call);
      }

      // Execute all read-only diagnostic tools right away
      for (const call of readOnlyCalls) {
        const args = safeJsonParse(call.function.arguments);
        const friendly = TOOL_TRACE_LABELS[call.function.name] || `Inspected ${call.function.name.replace(/_/g, ' ')}`;
        try {
          const output = await this.executeReadOnlyTool(call.function.name, args);
          trace.push({ tool: call.function.name, summary: friendly, ok: true });
          this.conversation.push({
            role: 'tool',
            tool_call_id: call.id,
            name: call.function.name,
            content: output.slice(0, 12_000),
          });
        } catch (error) {
          const msg = String((error as Error).message);
          trace.push({ tool: call.function.name, summary: `${friendly} (${msg})`, ok: false });
          this.conversation.push({
            role: 'tool',
            tool_call_id: call.id,
            name: call.function.name,
            content: JSON.stringify({ error: msg }),
          });
        }
      }

      // Convert mutating tool calls into structured Approval-First Proposals!
      if (mutationCalls.length) {
        for (const call of mutationCalls) {
          const args = safeJsonParse(call.function.arguments);
          try {
            const proposal = await this.buildProposal(call.function.name, args);
            this.proposals.set(proposal.id, proposal);
            createdProposals.push(proposal);

            if (this.autoApproveSafe && proposal.risk === 'safe' && SAFE_AUTO_APPROVE_TOOLS.has(proposal.tool)) {
              await this.approveProposal(proposal.id);
              this.conversation.push({
                role: 'tool',
                tool_call_id: call.id,
                name: call.function.name,
                content: JSON.stringify({ autoApproved: true, status: proposal.status, result: proposal.resultMessage }),
              });
            } else {
              this.conversation.push({
                role: 'tool',
                tool_call_id: call.id,
                name: call.function.name,
                content: JSON.stringify({ status: 'awaiting_user_approval', proposalId: proposal.id }),
              });
            }
          } catch (error) {
            const msg = String((error as Error).message);
            trace.push({ tool: call.function.name, summary: `Could not prepare fix: ${msg}`, ok: false });
            this.conversation.push({
              role: 'tool',
              tool_call_id: call.id,
              name: call.function.name,
              content: JSON.stringify({ error: msg }),
            });
          }
        }
        if (!finalContent) {
          const allApplied = createdProposals.length > 0 && createdProposals.every((p) => p.status === 'applied');
          finalContent = allApplied
            ? `Applied ${createdProposals.length} safe fix(es) automatically with a backup snapshot.`
            : createdProposals.length
              ? `I prepared ${createdProposals.length} proposed fix(es) below. Review the preview and click Approve to apply with an automatic backup.`
              : 'I ran into an issue preparing that change — see the trace above for details.';
        }
        break;
      }
    }

    const reply: AgentUiMessage = {
      id: randomUUID(),
      role: 'assistant',
      content: finalContent || 'Done inspecting your server.',
      model: finalModel,
      ...(trace.length ? { toolTrace: trace } : {}),
      ...(createdProposals.length ? { proposals: createdProposals } : {}),
      timestamp: Date.now(),
    };
    this.uiMessages.push(reply);
    return { reply, quota: this.latestQuota, autoApproveSafeFixes: this.autoApproveSafe };
  }

  private async executeReadOnlyTool(name: string, args: Record<string, unknown>): Promise<string> {
    const state = await this.app.getState();
    const server = state.server;
    if (!server) return JSON.stringify({ error: 'No active server is currently selected in SeedHost.' });

    if (name === 'read_server_summary') {
      return JSON.stringify({
        id: server.id,
        name: server.name,
        game: server.game ?? 'minecraft',
        state: server.state,
        playerPort: server.playerPort,
        currentHeapMiB: parseCurrentXmxMiB(server.profile?.args),
        modTarget: server.game === 'rust' ? null : server.modTarget,
        rust: server.game === 'rust' ? server.rust : null,
        systemMemoryMiB: state.system.totalMemoryMiB,
        lastCrash: server.lastCrash,
        ownershipState: server.ownership?.state,
      });
    }

    if (name === 'read_latest_logs') {
      const limit = Math.min(200, Math.max(10, Number(args.lines) || 80));
      const rustCfg = server.game === 'rust' ? await readRustConfig(server.serverDir).catch(() => null) : null;
      const liveTail = (state.logs ?? []).slice(-limit).map((l) => sanitizeRustLogLine(l, rustCfg?.rconPassword));
      let fileTail = '';
      if (server.game !== 'rust') {
        const logPath = path.join(server.serverDir, 'logs', 'latest.log');
        const raw = await readFile(logPath, 'utf8').catch(() => '');
        if (raw) fileTail = raw.split(/\r?\n/).slice(-limit).join('\n');
      }
      return JSON.stringify({ liveConsoleTail: liveTail, latestLogTail: fileTail.slice(-8000) });
    }

    if (name === 'read_crash_reports') {
      if (server.game === 'rust') {
        return JSON.stringify({ reports: [], note: 'Rust servers log crashes to console/output rather than Minecraft crash-reports/.' });
      }
      const list = await listCrashReports(server.serverDir).catch(() => []);
      const newest = list[0] ? await readCrashReport(server.serverDir, list[0].filename).catch(() => null) : null;
      return JSON.stringify({
        count: list.length,
        recent: list.slice(0, 5),
        newestExcerpt: newest ? newest.text.slice(0, 4000) : null,
      });
    }

    if (name === 'list_mods_or_plugins') {
      if (server.game === 'rust') {
        const plugins = await listRustPlugins(server.serverDir).catch(() => []);
        return JSON.stringify({ game: 'rust', modFramework: server.rust?.config?.modFramework ?? 'vanilla', plugins });
      }
      return JSON.stringify({
        game: 'minecraft',
        loader: server.modTarget?.loader,
        gameVersion: server.modTarget?.gameVersion,
        serverMods: server.mods?.server?.map((m: any) => ({ name: m.name, version: m.version, title: m.title })) ?? [],
        modSafety: server.modSafety,
      });
    }

    if (name === 'read_config_file') {
      const filename = String(args.filename ?? '').trim().replaceAll('\\', '/');
      if (!filename || filename.includes('..')) throw new Error('Invalid config filename');
      if (filename === 'seedhost-rust.json') {
        const cfg = await readRustConfig(server.serverDir);
        return JSON.stringify(cfg ? redactRustConfigForUi(cfg) : { error: 'Not a Rust server' });
      }
      if (filename === 'server.cfg' && server.game === 'rust') {
        const cfg = await readRustConfig(server.serverDir);
        const text = cfg ? await readRustServerCfgRaw(server.serverDir, cfg.identity) : '';
        return text || '(empty server.cfg)';
      }
      if (filename.startsWith('oxide/config/') && filename.endsWith('.json') && server.game === 'rust') {
        const plugin = path.basename(filename, '.json');
        const text = await readRustPluginConfig(server.serverDir, plugin);
        return text ?? '(plugin config not found)';
      }
      const allowedMc = new Set(['server.properties', 'bukkit.yml', 'spigot.yml', 'config/paper-global.yml', 'config/paper-world-defaults.yml', 'ops.json', 'whitelist.json']);
      if (allowedMc.has(filename)) {
        const raw = await readFile(path.join(server.serverDir, filename), 'utf8').catch(() => '');
        return raw ? raw.slice(0, 8000) : `(file ${filename} not found)`;
      }
      throw new Error(`Reading "${filename}" is not permitted by the safe config allowlist`);
    }

    if (name === 'inspect_memory_advice') {
      const serverMods = server.mods?.server ?? [];
      const modBytes = serverMods.reduce((sum: number, m: any) => sum + Number(m?.size ?? 0), 0);
      const advice = adviseMemory({
        totalMiB: state.system.totalMemoryMiB,
        freeMiB: Math.floor(freemem() / 1048576),
        loader: server.modTarget?.loader ?? null,
        modCount: serverMods.length,
        modBytes,
        maxPlayers: null,
        viewDistance: null,
      });
      return JSON.stringify({
        totalSystemMemoryMiB: state.system.totalMemoryMiB,
        currentHeapMiB: parseCurrentXmxMiB(server.profile?.args),
        advice,
      });
    }

    if (name === 'inspect_performance_and_backups') {
      const [dashboard, snapshots] = await Promise.all([
        this.app.getServerDashboard(server.id).catch(() => null),
        this.app.listSnapshots().catch(() => []),
      ]);
      return JSON.stringify({
        performance: dashboard?.performance ?? null,
        players: dashboard?.players ?? null,
        backupCount: snapshots.length,
        latestBackups: snapshots.slice(0, 5).map((b: any) => ({
          id: b.id?.slice(0, 8),
          createdAt: b.createdAt,
          sizeBytes: b.sizeBytes,
          pinned: b.pinned,
          note: b.note,
        })),
      });
    }

    if (name === 'search_modrinth_mods') {
      if (server.game === 'rust') {
        return JSON.stringify({ error: 'Modrinth is for Minecraft servers. Rust uses Oxide (.cs) plugins.' });
      }
      const query = String(args.query ?? '').trim();
      if (!query) throw new Error('Provide a search query for Modrinth');
      const res = await this.app.searchMods({ query, offset: 0 });
      return JSON.stringify({
        totalHits: res.total,
        hits: res.hits.slice(0, 8).map((h: any) => ({
          projectId: h.projectId,
          slug: h.slug,
          title: h.title,
          description: h.description?.slice(0, 140),
          downloads: h.downloads,
          installed: h.installed,
        })),
      });
    }

    if (name === 'check_mod_updates') {
      if (server.game === 'rust') {
        return JSON.stringify({ note: 'Rust Oxide plugins are managed manually; use "Check for Rust update" to update the Rust server.' });
      }
      const details = await this.app.describeInstalledMods();
      const outdated = details.mods
        .filter((m) => m.update)
        .map((m) => ({
          title: m.title,
          filename: m.name,
          currentVersion: m.versionNumber,
          latestVersion: m.update?.versionNumber,
        }));
      return JSON.stringify({ totalMods: details.mods.length, updatesAvailable: outdated.length, outdated });
    }

    throw new Error(`Unknown diagnostic tool: ${name}`);
  }

  private async buildProposal(tool: string, args: Record<string, unknown>): Promise<AgentActionProposal> {
    const state = await this.app.getState();
    const server = state.server;
    if (!server) throw new Error('No active server selected');

    const reason = String(args.reason ?? 'Recommended by SeedHost Agentic Server Engineer').slice(0, 300);
    const risk: AgentActionRisk = DESTRUCTIVE_TOOLS.has(tool)
      ? 'destructive'
      : SAFE_AUTO_APPROVE_TOOLS.has(tool)
        ? 'safe'
        : 'moderate';
    const requiresStoppedServer = REQUIRES_STOPPED_TOOLS.has(tool);

    let title = `Apply ${tool}`;
    let summary = reason;
    let diffPreview = JSON.stringify(args, null, 2);

    if (tool === 'edit_server_property') {
      const key = String(args.key ?? '').trim();
      const value = String(args.value ?? '').trim();
      if (!key || BLOCKED_PROPERTY_KEYS.has(key.toLowerCase())) {
        throw new Error(`Editing "${key}" is blocked by SeedHost safety policy`);
      }
      const currentRaw = await readFile(path.join(server.serverDir, 'server.properties'), 'utf8').catch(() => '');
      const oldVal = currentRaw.split(/\r?\n/).find((l: string) => l.startsWith(`${key}=`))?.split('=').slice(1).join('=') ?? '(unset)';
      title = `Update server.properties: ${key}`;
      summary = `Change ${key} from ${oldVal} to ${value}`;
      diffPreview = `- ${key}=${oldVal}\n+ ${key}=${value}`;
    } else if (tool === 'edit_server_properties_batch') {
      const rawChanges = (args.changes && typeof args.changes === 'object' && !Array.isArray(args.changes))
        ? (args.changes as Record<string, unknown>)
        : {};
      const entries = Object.entries(rawChanges)
        .map(([k, v]) => [k.trim(), String(v ?? '').trim()] as const)
        .filter(([k]) => Boolean(k));
      if (!entries.length) throw new Error('No server.properties changes specified');
      for (const [k] of entries) {
        if (BLOCKED_PROPERTY_KEYS.has(k.toLowerCase())) {
          throw new Error(`Editing "${k}" is blocked by SeedHost safety policy`);
        }
      }
      const currentRaw = await readFile(path.join(server.serverDir, 'server.properties'), 'utf8').catch(() => '');
      const lines = currentRaw.split(/\r?\n/);
      const diffLines: string[] = [];
      for (const [k, v] of entries) {
        const oldVal = lines.find((l) => l.startsWith(`${k}=`))?.split('=').slice(1).join('=') ?? '(unset)';
        diffLines.push(`- ${k}=${oldVal}`);
        diffLines.push(`+ ${k}=${v}`);
      }
      title = `Update ${entries.length} server.properties setting${entries.length > 1 ? 's' : ''}`;
      summary = entries.map(([k, v]) => `${k}=${v}`).join(', ');
      diffPreview = diffLines.join('\n');
    } else if (tool === 'set_minecraft_memory') {
      const memoryMiB = Math.round(Number(args.memoryMiB) || 0);
      if (!Number.isFinite(memoryMiB) || memoryMiB < 1024 || memoryMiB > 65536) {
        throw new Error('Memory must be between 1024 MiB (1 GB) and 65536 MiB (64 GB)');
      }
      const current = parseCurrentXmxMiB(server.profile?.args);
      const gb = (memoryMiB / 1024).toFixed(memoryMiB % 1024 === 0 ? 0 : 1);
      title = `Set server RAM to ${gb} GB (${memoryMiB} MiB)`;
      summary = current ? `Change JVM heap from ${current} MiB to ${memoryMiB} MiB` : `Set JVM heap to ${memoryMiB} MiB`;
      diffPreview = `${current ? `- -Xmx${current}M\n` : ''}+ -Xmx${memoryMiB}M`;
    } else if (tool === 'install_modrinth_mod') {
      const projectId = String(args.projectId ?? '').trim();
      if (!projectId) throw new Error('Missing Modrinth projectId');
      const modTitle = String(args.title ?? projectId).trim();
      title = `Install Modrinth mod: ${modTitle}`;
      summary = `Download and verify ${modTitle} (plus required dependencies) from Modrinth`;
      diffPreview = `+ modrinth:${projectId} (${modTitle})`;
    } else if (tool === 'update_all_mods') {
      title = 'Update all outdated Minecraft mods';
      summary = 'Save a backup, then update every compatible mod with a newer version';
      diffPreview = '+ update all compatible Modrinth mods (backup saved first)';
    } else if (tool === 'manage_minecraft_player') {
      const action = String(args.action ?? '').trim();
      const playerName = String(args.playerName ?? '').trim();
      if (!/^[A-Za-z0-9_]{1,16}$/.test(playerName)) {
        throw new Error('Invalid Minecraft player name');
      }
      const actionLabels: Record<string, string> = {
        'whitelist-add': 'Add to whitelist',
        'whitelist-remove': 'Remove from whitelist',
        op: 'Grant Operator (OP)',
        deop: 'Revoke Operator (OP)',
        kick: 'Kick player',
        ban: 'Ban player',
        pardon: 'Unban player',
      };
      title = `${actionLabels[action] ?? action}: ${playerName}`;
      summary = `${actionLabels[action] ?? action} for ${playerName}`;
      diffPreview = `> ${action} ${playerName}`;
    } else if (tool === 'create_backup_snapshot') {
      title = 'Save verified world backup';
      summary = 'Create a local SeedHost snapshot of your server right now';
      diffPreview = '+ create verified snapshot';
    } else if (tool === 'edit_rust_config') {
      const patch = (args.patch && typeof args.patch === 'object' ? args.patch : {}) as Record<string, unknown>;
      delete patch.rconPassword;
      title = 'Update Rust server settings';
      summary = `Update Rust config keys: ${Object.keys(patch).join(', ')}`;
      diffPreview = Object.entries(patch).map(([k, v]) => `+ ${k}: ${JSON.stringify(v)}`).join('\n');
    } else if (tool === 'edit_rust_plugin_config') {
      const pluginName = String(args.pluginName ?? '');
      title = `Edit Oxide config: ${pluginName}.json`;
      summary = `Update JSON config for Rust plugin ${pluginName}`;
      diffPreview = String(args.jsonContent ?? '').slice(0, 600);
    } else if (tool === 'toggle_rust_plugin') {
      const pluginName = String(args.pluginName ?? '');
      const enabled = Boolean(args.enabled);
      title = `${enabled ? 'Enable' : 'Disable'} Oxide plugin: ${pluginName}`;
      summary = `${enabled ? 'Enable' : 'Disable'} ${pluginName}.cs`;
      diffPreview = `${enabled ? '+' : '-'} oxide/plugins/${pluginName}.cs`;
    } else if (tool === 'remove_minecraft_mod') {
      const filename = String(args.filename ?? '');
      title = `Remove Minecraft mod: ${filename}`;
      summary = `Take a safety backup and remove ${filename}`;
      diffPreview = `- mods/${filename}`;
    } else if (tool === 'remove_rust_plugin') {
      const pluginName = String(args.pluginName ?? '');
      title = `Remove Oxide plugin: ${pluginName}`;
      summary = `Permanently delete oxide/plugins/${pluginName}.cs`;
      diffPreview = `- oxide/plugins/${pluginName}.cs`;
    } else if (tool === 'run_console_command') {
      const command = String(args.command ?? '').trim();
      title = 'Run console command';
      summary = `Send "${command}" to the live server console`;
      diffPreview = `> ${command}`;
    } else if (tool === 'restart_server') {
      title = 'Restart server cleanly';
      summary = 'Save, stop, and restart the active server';
      diffPreview = 'stop -> snapshot -> start';
    } else if (tool === 'wipe_rust_map') {
      const mode = args.mode === 'full' ? 'full' : 'map';
      title = mode === 'full' ? 'Rust Full Wipe (Map + Blueprints)' : 'Rust Map Wipe (Keep Blueprints)';
      summary = `Take automatic pre-wipe backup, then perform ${mode} wipe`;
      diffPreview = mode === 'full' ? '- *.map, *.sav, player.blueprints.*.db' : '- *.map, *.sav (blueprints preserved)';
    }

    return {
      id: randomUUID(),
      serverId: server.id,
      tool,
      title,
      summary,
      reason,
      risk,
      requiresStoppedServer,
      diffPreview,
      args,
      status: 'pending',
      resultMessage: null,
      createdAt: Date.now(),
    };
  }

  async approveProposal(
    proposalId: string,
    options: { stopAndRestartIfRunning?: boolean } = {},
  ): Promise<AgentActionProposal> {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) throw new Error('Proposal not found');
    if (proposal.status !== 'pending') return proposal;

    const state = await this.app.getState();
    const server = state.server;
    if (!server || server.id !== proposal.serverId) {
      proposal.status = 'failed';
      proposal.resultMessage = 'Active server changed since this fix was proposed.';
      return proposal;
    }

    const wasRunning = server.state === 'running';
    let restarted = false, stopped = false, applied = false;

    try {
      if (proposal.requiresStoppedServer && server.state !== 'offline' && server.state !== 'failed') {
        if (options.stopAndRestartIfRunning && wasRunning) {
          await this.app.stopServer();
          stopped = true;
        } else {
          throw new Error('Server is currently running — click "Stop, Apply & Restart" or stop the server first.');
        }
      }

      const args = proposal.args;
      switch (proposal.tool) {
        case 'edit_server_property': {
          const key = String(args.key ?? '').trim();
          const value = String(args.value ?? '').trim();
          await this.app.createSnapshot();
          const currentRaw = await readFile(path.join(server.serverDir, 'server.properties'), 'utf8').catch(() => '');
          const nextText = patchServerProperties(currentRaw, { [key]: value });
          const { durableWriteFile } = await import('./atomic-fs.js');
          await durableWriteFile(path.join(server.serverDir, 'server.properties'), nextText);
          await this.app.createSnapshot();
          proposal.resultMessage = `Updated ${key}=${value} in server.properties (pre-edit backup saved).`;
          break;
        }
        case 'edit_server_properties_batch': {
          const changesObj = (args.changes && typeof args.changes === 'object') ? (args.changes as Record<string, unknown>) : {};
          const patch: Record<string, string> = {};
          for (const [k, v] of Object.entries(changesObj)) {
            const cleanKey = k.trim();
            if (!cleanKey || BLOCKED_PROPERTY_KEYS.has(cleanKey.toLowerCase())) {
              throw new Error(`Editing "${cleanKey}" is blocked by SeedHost safety policy`);
            }
            patch[cleanKey] = String(v ?? '').trim();
          }
          await this.app.createSnapshot();
          const currentRaw = await readFile(path.join(server.serverDir, 'server.properties'), 'utf8').catch(() => '');
          const nextText = patchServerProperties(currentRaw, patch);
          const { durableWriteFile } = await import('./atomic-fs.js');
          await durableWriteFile(path.join(server.serverDir, 'server.properties'), nextText);
          await this.app.createSnapshot();
          proposal.resultMessage = `Updated ${Object.keys(patch).length} setting(s) in server.properties (pre-edit backup saved).`;
          break;
        }
        case 'set_minecraft_memory': {
          const memoryMiB = Math.round(Number(args.memoryMiB) || 0);
          if (!server.profile?.executable) throw new Error('Server has no configured Java runtime yet.');
          await this.app.configureSimpleProfile({
            javaExecutable: server.profile.executable,
            memoryMiB,
          });
          proposal.resultMessage = `Updated server RAM to ${(memoryMiB / 1024).toFixed(memoryMiB % 1024 === 0 ? 0 : 1)} GB (${memoryMiB} MiB).`;
          break;
        }
        case 'install_modrinth_mod': {
          const projectId = String(args.projectId ?? '').trim();
          const out = await this.app.installMod({ projectId });
          const names = out.installed.map((m) => m.title).join(', ');
          proposal.resultMessage = out.installed.length
            ? `Installed ${names} from Modrinth (backup saved first).`
            : 'Mod is already installed.';
          break;
        }
        case 'update_all_mods': {
          const out = await this.app.updateAllMods();
          proposal.resultMessage = out.updated.length
            ? `Updated ${out.updated.length} mod(s): ${out.updated.map((u) => u.title).join(', ')}.`
            : 'All installed mods are already up to date.';
          break;
        }
        case 'manage_minecraft_player': {
          const action = String(args.action ?? '').trim();
          const playerName = String(args.playerName ?? '').trim();
          if (action === 'op' || action === 'deop') {
            await this.app.manageOperator(server.id, action, playerName);
          } else {
            await this.app.managePlayer(server.id, action, playerName, String(args.reason ?? ''));
          }
          proposal.resultMessage = `Completed "${action}" for ${playerName}.`;
          break;
        }
        case 'create_backup_snapshot': {
          await this.app.createSnapshot();
          proposal.resultMessage = 'Saved a verified local backup snapshot.';
          break;
        }
        case 'edit_rust_config': {
          const patch = { ...((args.patch as Record<string, unknown>) ?? {}) };
          delete patch.rconPassword;
          await this.app.updateRustConfig(server.id, patch);
          proposal.resultMessage = 'Updated Rust configuration and saved a snapshot.';
          break;
        }
        case 'edit_rust_plugin_config': {
          await this.app.writeRustPluginConfig(server.id, String(args.pluginName ?? ''), String(args.jsonContent ?? '{}'));
          proposal.resultMessage = `Updated oxide/config/${args.pluginName}.json.`;
          break;
        }
        case 'toggle_rust_plugin': {
          const enabled = Boolean(args.enabled);
          await this.app.setRustPluginEnabled(server.id, String(args.pluginName ?? ''), enabled);
          proposal.resultMessage = `${enabled ? 'Enabled' : 'Disabled'} Oxide plugin ${args.pluginName}.`;
          break;
        }
        case 'remove_minecraft_mod': {
          const filename = String(args.filename ?? '').trim();
          await this.app.createSnapshot();
          await this.app.removeMod('server', filename);
          proposal.resultMessage = `Backed up world and removed mod ${filename}.`;
          break;
        }
        case 'remove_rust_plugin': {
          await this.app.removeRustPlugin(server.id, String(args.pluginName ?? ''));
          proposal.resultMessage = `Removed Oxide plugin ${args.pluginName}.`;
          break;
        }
        case 'run_console_command': {
          const cmd = String(args.command ?? '').trim();
          if (!cmd || /[\r\n]/.test(cmd)) throw new Error('Invalid console command');
          this.app.sendCommand(cmd);
          proposal.resultMessage = `Sent "${cmd}" to server console.`;
          break;
        }
        case 'restart_server': {
          if (server.state === 'running') {
            await this.app.stopServer();
          }
          await this.app.startServer(true);
          proposal.resultMessage = 'Server restarted cleanly.';
          break;
        }
        case 'wipe_rust_map': {
          const mode = args.mode === 'full' ? 'full' : 'map';
          const seed = typeof args.seed === 'number' ? args.seed : 'random';
          const res = await this.app.wipeRustServer(server.id, { mode, seed });
          proposal.resultMessage = `Completed Rust ${mode} wipe (pre-wipe backup ${res.safetySnapshotId.slice(0, 8)}, new seed ${res.config.seed}).`;
          break;
        }
        default:
          throw new Error(`Unsupported proposal tool: ${proposal.tool}`);
      }

      applied = true;
      if (wasRunning && options.stopAndRestartIfRunning && proposal.requiresStoppedServer && proposal.tool !== 'wipe_rust_map') {
        await this.app.startServer(true);
        restarted = true;
      }
      if (restarted && proposal.resultMessage) {
        proposal.resultMessage += ' Server restarted cleanly.';
      }
      proposal.status = 'applied';
    } catch (error) {
      proposal.status = 'failed';
      proposal.resultMessage = String((error as Error).message);
      if (stopped && applied) proposal.resultMessage = `The change was made, but the server didn’t start again: ${proposal.resultMessage}`;
      else if (stopped) {
        // It was stopped only for this change, so it doesn't stay off because the change failed.
        proposal.resultMessage += await this.app.startServer(true).then(() => ' Nothing was changed, and the server is running again.', (again) => ` The server is stopped: ${String((again as Error).message)}`);
      }
    }
    return proposal;
  }

  rejectProposal(proposalId: string): AgentActionProposal {
    const proposal = this.proposals.get(proposalId);
    if (!proposal) throw new Error('Proposal not found');
    if (proposal.status === 'pending') {
      proposal.status = 'rejected';
      proposal.resultMessage = 'Dismissed by user.';
    }
    return proposal;
  }
}
