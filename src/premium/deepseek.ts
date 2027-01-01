export interface AgentChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  name?: string;
  tool_calls?: AgentToolCall[];
}

export interface AgentToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface AgentToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface DeepSeekProxyConfig {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  devMock?: boolean;
  timeoutMs?: number;
}

export interface DeepSeekUsageBreakdown {
  promptTokens: number;
  cachedPromptTokens: number;
  cacheMissPromptTokens: number;
  completionTokens: number;
  totalTokens: number;
  peak: boolean;
  /** Exact DeepSeek API cost in micro-dollars (1 USD = 1,000,000 micro-dollars). */
  costMicroUsd: number;
}

export interface DeepSeekCompletionResult {
  model: string;
  content: string | null;
  toolCalls: AgentToolCall[];
  finishReason: string;
  usage: DeepSeekUsageBreakdown;
}

export const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1';
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-flash'; // DeepSeek V4.1 Flash

// State Council days off, inclusive (YYYYMMDD). Refresh when next year's schedule is published.
// https://www.gov.cn/zhengce/content/202511/content_7047090.htm
// https://www.gov.cn/zhengce/content/202611/content_7085101.htm
const CHINESE_PUBLIC_HOLIDAYS = [
  [20260101, 20260103], [20260215, 20260223], [20260404, 20260406], [20260501, 20260505],
  [20260619, 20260621], [20260925, 20260927], [20261001, 20261007],
  [20270101, 20270103], [20270205, 20270213], [20270403, 20270405], [20270501, 20270505],
  [20270609, 20270609], [20270915, 20270915], [20271001, 20271007],
] as const;

/**
 * Official DeepSeek V4.1 Flash (`deepseek-flash`) pricing per 1M tokens (USD):
 * - Peak (Mon–Fri 01:00–04:00 UTC and 06:00–10:00 UTC):
 *   input miss $0.30, input cache hit $0.006, output $1.20
 * - Off-Peak (all other hours & weekends — 50% off):
 *   input miss $0.15, input cache hit $0.003, output $0.60
 */
export function isDeepSeekPeakUtc(now = new Date()): boolean {
  const day = now.getUTCDay(); // 0=Sun, 6=Sat
  if (day === 0 || day === 6) return false;
  const date = now.getUTCFullYear() * 10000 + (now.getUTCMonth() + 1) * 100 + now.getUTCDate();
  if (CHINESE_PUBLIC_HOLIDAYS.some(([start, end]) => start <= date && date <= end)) return false;
  const hour = now.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

/**
 * Compute exact DeepSeek V4.1 Flash API spend in integer micro-dollars (1 USD = 1,000,000 micro-dollars).
 * Uses `Math.ceil` so fractional sub-micro-dollars always round conservatively in favor of protecting margin.
 */
export function calculateDeepSeekCostMicroUsd(
  usage: { promptTokens: number; cachedPromptTokens?: number; completionTokens: number },
  now = new Date(),
): { peak: boolean; cacheMissPromptTokens: number; cachedPromptTokens: number; costMicroUsd: number } {
  const prompt = Math.max(0, Math.floor(usage.promptTokens || 0));
  const cached = Math.min(prompt, Math.max(0, Math.floor(usage.cachedPromptTokens || 0)));
  const miss = prompt - cached;
  const completion = Math.max(0, Math.floor(usage.completionTokens || 0));
  const peak = isDeepSeekPeakUtc(now);
  // Sum integer nano-dollars before rounding once. Binary floating point can turn an
  // exact six micro-dollar charge into 6.000000000000001 and bill seven instead.
  const nanoUsd = (miss * 150 + cached * 3 + completion * 600) * (peak ? 2 : 1);
  const costMicroUsd = Math.ceil(nanoUsd / 1000);
  return { peak, cacheMissPromptTokens: miss, cachedPromptTokens: cached, costMicroUsd };
}

/**
 * Compute the maximum safe `max_tokens` for a completion call so a single reply cannot overshoot
 * the subscriber's remaining DeepSeek API dollar budget.
 */
export function maxCompletionTokensForBudget(remainingMicroUsd: number, requestedMaxTokens: number, now = new Date()): number {
  const clampedRequested = Math.min(4096, Math.max(128, Math.floor(requestedMaxTokens || 1536)));
  if (remainingMicroUsd <= 0) return 0;
  // The caller must deduct prompt cost before asking for an output limit.
  const outRate = isDeepSeekPeakUtc(now) ? 1.20 : 0.60;
  const affordable = Math.floor(remainingMicroUsd / outRate);
  return Math.max(0, Math.min(clampedRequested, affordable));
}

/** Budget text and tool schemas before sending them. Allow one token per UTF-8 byte plus
 * chat framing, at peak, uncached rates. Never count on cache hits or off-peak discounts. */
export function reserveDeepSeekRequest(remaining: number, requested: number, messages: AgentChatMessage[], tools?: AgentToolSpec[]) {
  const bytes = Buffer.byteLength(JSON.stringify({ messages, tools }), 'utf8');
  const framing = 1024 + 128 * (messages.length + (tools?.length ?? 0));
  const inputCost = Math.ceil((bytes + framing) * 3 / 10);
  const available = Math.max(0, remaining - inputCost);
  const maxTokens = Math.min(maxCompletionTokensForBudget(available, requested), Math.floor(available * 5 / 6));
  return { maxTokens, amount: inputCost + Math.ceil(maxTokens * 6 / 5) };
}

export class DeepSeekRejected extends Error {}

/** A billable response with no safe turn to deliver. Still settle its measured usage. */
export class DeepSeekInvalidReply extends Error {
  constructor(readonly usage: DeepSeekUsageBreakdown) {
    super('Server Engineer received an incomplete reply. No actions were sent.');
  }
}

function readToolCalls(input: unknown, tools: AgentToolSpec[] | undefined): AgentToolCall[] | null {
  if (input == null) return [];
  if (!Array.isArray(input)) return null;
  const ids = new Set<string>();
  const calls: AgentToolCall[] = [];
  for (const call of input) {
    const fn = call?.function;
    if (call?.type !== 'function' || typeof call.id !== 'string' || !call.id.trim() || ids.has(call.id)
      || typeof fn?.name !== 'string' || !tools?.some(tool => tool.function.name === fn.name)
      || typeof fn.arguments !== 'string') return null;
    let args: unknown;
    try { args = JSON.parse(fn.arguments); } catch { return null; }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
    ids.add(call.id);
    calls.push({ id: call.id, type: 'function', function: { name: fn.name, arguments: fn.arguments } });
  }
  return calls;
}

/** Check pairing before reserving a turn. The provider rejects orphan or repeated tool results. */
export function validAgentExchange(messages: AgentChatMessage[], tools?: AgentToolSpec[]): boolean {
  const names = new Set<string>();
  for (const tool of tools ?? []) {
    const spec = tool?.function;
    if (tool?.type !== 'function' || typeof spec?.name !== 'string' || !/^[\w-]{1,64}$/.test(spec.name)
      || names.has(spec.name) || !spec.parameters || typeof spec.parameters !== 'object' || Array.isArray(spec.parameters)) return false;
    names.add(spec.name);
  }
  const results = new Set<string>();
  for (const message of messages) {
    if (!message || !['system', 'user', 'assistant', 'tool'].includes(message.role)) return false;
    if (message.role === 'tool') {
      if (typeof message.content !== 'string' || !message.tool_call_id || !results.delete(message.tool_call_id)) return false;
    } else if (results.size) return false;
    if (message.tool_calls != null && message.role !== 'assistant') return false;
    const calls = readToolCalls(message.tool_calls, tools);
    if (!calls || (typeof message.content !== 'string' && !(message.content === null && calls.length))) return false;
    for (const call of calls) results.add(call.id);
  }
  return !results.size;
}

/**
 * Proxy a tool-capable chat completion to DeepSeek V4.1 Flash (`deepseek-flash` by default,
 * with configurable OpenAI-compatible baseUrl). API keys stay strictly server-side.
 */
export async function completeDeepSeekChat(
  config: DeepSeekProxyConfig,
  input: {
    messages: AgentChatMessage[];
    tools?: AgentToolSpec[];
    maxTokens?: number;
    temperature?: number;
    now?: Date;
  },
): Promise<DeepSeekCompletionResult> {
  const model = config.model || DEFAULT_DEEPSEEK_MODEL;
  const now = input.now ?? new Date();
  if (!config.apiKey) {
    if (config.devMock) {
      return mockDeepSeekResponse(model, input.messages, input.tools, now);
    }
    throw new DeepSeekRejected('DeepSeek API key is not configured on the SeedHost Premium server');
  }

  const baseUrl = (config.baseUrl || DEFAULT_DEEPSEEK_BASE_URL).replace(/\/$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('DeepSeek request timed out')), config.timeoutMs ?? 60_000);

  try {
    const body: Record<string, unknown> = {
      model,
      messages: input.messages,
      max_tokens: Math.min(4096, Math.max(64, input.maxTokens ?? 1536)),
      temperature: input.temperature ?? 0.2,
    };
    if (input.tools?.length) {
      // Flash defaults to thinking mode, which requires replaying private reasoning
      // between calls. Engineer keeps only the actual tool exchange and final answers.
      if (model === DEFAULT_DEEPSEEK_MODEL) body.thinking = { type: 'disabled' };
      body.tools = input.tools;
      body.tool_choice = 'auto';
    }

    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const data = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      const ErrorType = res.status >= 400 && res.status < 500 ? DeepSeekRejected : Error;
      throw new ErrorType(`DeepSeek API error (${res.status})`);
    }

    if (![data?.usage?.prompt_tokens, data?.usage?.completion_tokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error('Missing DeepSeek usage; the cost reservation is pending reconciliation.');
    }
    const promptTokens = data.usage.prompt_tokens as number;
    const cachedPromptTokens = data.usage.prompt_cache_hit_tokens ?? data.usage.prompt_tokens_details?.cached_tokens ?? 0;
    const completionTokens = data.usage.completion_tokens as number;
    if (!Number.isSafeInteger(cachedPromptTokens) || cachedPromptTokens < 0 || cachedPromptTokens > promptTokens
      || (promptTokens + completionTokens) > Number.MAX_SAFE_INTEGER / 1200) {
      throw new Error('Invalid DeepSeek usage; the cost reservation is pending reconciliation.');
    }
    const cost = calculateDeepSeekCostMicroUsd({ promptTokens, cachedPromptTokens, completionTokens }, now);
    const usage: DeepSeekUsageBreakdown = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, ...cost };
    const choice = data.choices?.[0];
    const message = choice?.message;
    const toolCalls = readToolCalls(message?.tool_calls, input.tools);
    const content = typeof message?.content === 'string' ? message.content : null;
    if (!toolCalls || (!content?.trim() && !toolCalls.length)) throw new DeepSeekInvalidReply(usage);
    return {
      model: String(data.model || model), content, toolCalls,
      finishReason: String(choice.finish_reason ?? (toolCalls.length ? 'tool_calls' : 'stop')),
      usage,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Deterministic dev/mock DeepSeek V4.1 Flash simulator for local testing without live API keys.
 */
function mockDeepSeekResponse(
  model: string,
  messages: AgentChatMessage[],
  tools: AgentToolSpec[] | undefined,
  now: Date,
): DeepSeekCompletionResult {
  const toolNames = new Set((tools ?? []).map((t) => t.function.name));
  const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content?.toLowerCase() ?? '';
  const hasToolResult = messages.some((m) => m.role === 'tool');

  const buildUsage = (promptTokens: number, cachedPromptTokens: number, completionTokens: number): DeepSeekUsageBreakdown => {
    const cost = calculateDeepSeekCostMicroUsd({ promptTokens, cachedPromptTokens, completionTokens }, now);
    return {
      promptTokens,
      cachedPromptTokens: cost.cachedPromptTokens,
      cacheMissPromptTokens: cost.cacheMissPromptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      peak: cost.peak,
      costMicroUsd: cost.costMicroUsd,
    };
  };

  if (!hasToolResult && toolNames.has('read_server_summary')) {
    const calls: AgentToolCall[] = [
      { id: 'mock_call_1', type: 'function', function: { name: 'read_server_summary', arguments: '{}' } },
    ];
    if ((lastUser.includes('crash') || lastUser.includes('error') || lastUser.includes('broken')) && toolNames.has('read_crash_reports')) {
      calls.push({ id: 'mock_call_2', type: 'function', function: { name: 'read_crash_reports', arguments: '{}' } });
    }
    if ((lastUser.includes('ram') || lastUser.includes('memory') || lastUser.includes('lag')) && toolNames.has('inspect_memory_advice')) {
      calls.push({ id: 'mock_call_3', type: 'function', function: { name: 'inspect_memory_advice', arguments: '{}' } });
    }
    if ((lastUser.includes('update') || lastUser.includes('mod') || lastUser.includes('plugin')) && toolNames.has('list_mods_or_plugins')) {
      calls.push({ id: 'mock_call_4', type: 'function', function: { name: 'list_mods_or_plugins', arguments: '{}' } });
    }
    if (toolNames.has('read_latest_logs')) {
      calls.push({ id: 'mock_call_5', type: 'function', function: { name: 'read_latest_logs', arguments: '{"lines":80}' } });
    }
    return {
      model: `${model} (dev-mock)`,
      content: null,
      toolCalls: calls,
      finishReason: 'tool_calls',
      usage: buildUsage(1200, 800, 64),
    };
  }

  const toolTexts = messages.filter((m) => m.role === 'tool').map((m) => m.content ?? '').join('\n');
  const isRust = toolTexts.includes('"game":"rust"') || lastUser.includes('rust');

  if ((lastUser.includes('backup') || lastUser.includes('snapshot')) && toolNames.has('create_backup_snapshot')) {
    return {
      model: `${model} (dev-mock)`,
      content: 'I can save a verified local backup snapshot of your server right now. Click **Approve & Apply** below.',
      toolCalls: [
        {
          id: 'mock_backup_1',
          type: 'function',
          function: {
            name: 'create_backup_snapshot',
            arguments: JSON.stringify({ reason: 'Create a verified local snapshot before making changes' }),
          },
        },
      ],
      finishReason: 'tool_calls',
      usage: buildUsage(1800, 1200, 90),
    };
  }

  if ((lastUser.includes('ram') || lastUser.includes('memory')) && !isRust && toolNames.has('set_minecraft_memory')) {
    return {
      model: `${model} (dev-mock)`,
      content: 'I checked your PC memory and current server profile. Giving Minecraft **4 GB (4096 MiB)** gives smooth chunk generation with plenty of room left for your game.',
      toolCalls: [
        {
          id: 'mock_ram_1',
          type: 'function',
          function: {
            name: 'set_minecraft_memory',
            arguments: JSON.stringify({ memoryMiB: 4096, reason: 'Allocate 4 GB RAM for smoother world loading and less GC stutter' }),
          },
        },
      ],
      finishReason: 'tool_calls',
      usage: buildUsage(2000, 1400, 110),
    };
  }

  if ((lastUser.includes('view-distance') || lastUser.includes('lag') || lastUser.includes('tps') || lastUser.includes('optimiz')) && !isRust) {
    if (toolNames.has('edit_server_properties_batch')) {
      return {
        model: `${model} (dev-mock)`,
        content: 'I inspected your server summary, RAM, and latest logs.\n\n**Recommended lag fix:**\n- Lower `view-distance` to **8** so the server loads fewer chunks per player.\n- Lower `simulation-distance` to **6** to reduce mob & redstone tick load.\n\nReview the preview below and click **Approve & Apply** — SeedHost will save a backup first.',
        toolCalls: [
          {
            id: 'mock_fix_batch_1',
            type: 'function',
            function: {
              name: 'edit_server_properties_batch',
              arguments: JSON.stringify({
                changes: { 'view-distance': '8', 'simulation-distance': '6' },
                reason: 'Reduce chunk and entity tick load to keep TPS smooth at 20.0',
              }),
            },
          },
        ],
        finishReason: 'tool_calls',
        usage: buildUsage(2400, 1800, 145),
      };
    }
    if (toolNames.has('edit_server_property')) {
      return {
        model: `${model} (dev-mock)`,
        content: 'I checked your server summary and logs. Lowering `view-distance` to `8` will reduce chunk load and stabilize TPS. Please review and approve the proposed config edit below.',
        toolCalls: [
          {
            id: 'mock_fix_1',
            type: 'function',
            function: {
              name: 'edit_server_property',
              arguments: JSON.stringify({ key: 'view-distance', value: '8', reason: 'Reduce chunk tick pressure to improve server TPS' }),
            },
          },
        ],
        finishReason: 'tool_calls',
        usage: buildUsage(2400, 1800, 140),
      };
    }
  }

  if ((lastUser.includes('seed') || lastUser.includes('wipe') || lastUser.includes('optimiz') || lastUser.includes('save')) && isRust && toolNames.has('edit_rust_config')) {
    return {
      model: `${model} (dev-mock)`,
      content: 'I inspected your Rust server configuration.\n\n**Recommended Rust tuning:**\n- Set `saveInterval` to **300 seconds** (5 minutes) to prevent save stutter while keeping progress safe.\n\nClick **Approve & Apply** below to update your config with an automatic backup.',
      toolCalls: [
        {
          id: 'mock_fix_rust_1',
          type: 'function',
          function: {
            name: 'edit_rust_config',
            arguments: JSON.stringify({ patch: { saveInterval: 300 }, reason: 'Ensure reliable 5-minute Rust auto-saves without lag spikes' }),
          },
        },
      ],
      finishReason: 'tool_calls',
      usage: buildUsage(2200, 1600, 120),
    };
  }

  return {
    model: `${model} (dev-mock)`,
    content: `I checked your live server diagnostics with **DeepSeek V4.1 Flash**.\n\n- Everything looks healthy right now.\n- You can ask me to **fix lag**, **tune RAM**, **search & install Modrinth mods**, **whitelist or OP players**, **save a backup**, or **diagnose a crash**.`,
    toolCalls: [],
    finishReason: 'stop',
    usage: buildUsage(1800, 1200, 95),
  };
}
