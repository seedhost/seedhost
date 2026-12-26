export type AgentTierId = 'none' | 'agent_starter' | 'agent_pro';
export type CloudSyncTierId = 'none' | 'sync_15gb' | 'sync_50gb';
export type PremiumAddonId = Exclude<AgentTierId | CloudSyncTierId, 'none'>;

export interface ModularSelection {
  agent: AgentTierId;
  cloudSync: CloudSyncTierId;
}

/** 1 USD = 1,000,000 micro-dollars (integer accounting avoids floating-point drift in SQLite). */
export const MICRO_USD_PER_DOLLAR = 1_000_000;

export interface AgentPlanSpec {
  id: Exclude<AgentTierId, 'none'>;
  category: 'agent';
  name: string;
  priceCents: number;
  /** Hard monthly DeepSeek API spend ceiling in cents ($1.50 for Standard, $3.00 for Pro). */
  apiBudgetCents: number;
  /** Exact same ceiling in micro-dollars for precise per-call cost enforcement. */
  apiBudgetMicroUsd: number;
  model: string;
  tagline: string;
  highlights: string[];
}

export interface CloudSyncPlanSpec {
  id: Exclude<CloudSyncTierId, 'none'>;
  category: 'cloudSync';
  name: string;
  priceCents: number;
  quotaBytes: number;
  quotaGb: number;
  tagline: string;
  highlights: string[];
}

const GIB = 1024 ** 3;

export const PREMIUM_AGENT_PLANS: readonly AgentPlanSpec[] = [
  {
    id: 'agent_starter',
    category: 'agent',
    name: 'Agentic Server Engineer Standard',
    priceCents: 250,
    apiBudgetCents: 150, // $1.50 max DeepSeek V4.1 Flash API spend per month
    apiBudgetMicroUsd: 1_500_000,
    model: 'deepseek-flash',
    tagline: 'AI server mechanic powered by DeepSeek V4.1 Flash',
    highlights: [
      'Generous monthly DeepSeek V4.1 Flash allowance',
      'Reads crash logs, configs & mod conflicts automatically',
      'Approval-first fixes with automatic pre-edit backup',
    ],
  },
  {
    id: 'agent_pro',
    category: 'agent',
    name: 'Agentic Server Engineer Pro',
    priceCents: 500,
    apiBudgetCents: 300, // $3.00 max DeepSeek V4.1 Flash API spend per month (2x Standard)
    apiBudgetMicroUsd: 3_000_000,
    model: 'deepseek-flash',
    tagline: '2x AI allowance for heavily modded Minecraft & Rust servers',
    highlights: [
      '2x monthly DeepSeek V4.1 Flash allowance',
      'Built for big modpacks, crash loops & Oxide plugin tuning',
      'Multi-step diagnostics + optional safe auto-fix toggle',
    ],
  },
];

export const PREMIUM_CLOUD_SYNC_PLANS: readonly CloudSyncPlanSpec[] = [
  {
    id: 'sync_15gb',
    category: 'cloudSync',
    name: 'Cloud Sync 15 GB',
    priceCents: 250,
    quotaBytes: 15 * GIB,
    quotaGb: 15,
    tagline: 'Encrypted off-site world backups & cross-PC sync',
    highlights: [
      '15 GB encrypted snapshot storage (AES-256-GCM)',
      'Auto-sync on server stop (Minecraft & Rust saves)',
      'Restore any backup on any PC signed into your account',
    ],
  },
  {
    id: 'sync_50gb',
    category: 'cloudSync',
    name: 'Cloud Sync 50 GB',
    priceCents: 500,
    quotaBytes: 50 * GIB,
    quotaGb: 50,
    tagline: 'Room for multiple large modpacks and long wipe histories',
    highlights: [
      '50 GB encrypted snapshot storage (AES-256-GCM)',
      'Auto-sync on stop + fast multi-world cloud history',
      'Ideal for big Minecraft modpacks & multi-wipe Rust servers',
    ],
  },
];

export const EMPTY_SELECTION: ModularSelection = {
  agent: 'none',
  cloudSync: 'none',
};

export interface PremiumEntitlements {
  active: boolean;
  agentTier: AgentTierId;
  agentBudgetCents: number;
  agentBudgetMicroUsd: number;
  agentModel: string;
  cloudSyncTier: CloudSyncTierId;
  cloudSyncQuotaBytes: number;
}

export interface ModularQuote {
  selection: ModularSelection;
  items: Array<{ id: PremiumAddonId; name: string; priceCents: number; category: 'agent' | 'cloudSync' }>;
  totalCents: number;
  formattedMonthly: string;
  entitlements: PremiumEntitlements;
}

export function validateModularSelection(raw: unknown): ModularSelection {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid SeedHost Premium plan selection');
  }
  const input = raw as Record<string, unknown>;
  const agent = (input.agent ?? 'none') as AgentTierId;
  const cloudSync = (input.cloudSync ?? 'none') as CloudSyncTierId;
  if (!['none', 'agent_starter', 'agent_pro'].includes(agent)) throw new Error('Invalid Agentic Server Engineer tier');
  if (!['none', 'sync_15gb', 'sync_50gb'].includes(cloudSync)) throw new Error('Invalid Cloud Sync tier');
  return { agent, cloudSync };
}

export function formatUsdCents(cents: number): string {
  const dollars = cents / 100;
  return `$${dollars.toFixed(2)}`;
}

export function entitlementsForSelection(selection: ModularSelection, active: boolean): PremiumEntitlements {
  const agentPlan = active ? PREMIUM_AGENT_PLANS.find((p) => p.id === selection.agent) : undefined;
  const syncPlan = active ? PREMIUM_CLOUD_SYNC_PLANS.find((p) => p.id === selection.cloudSync) : undefined;
  return {
    active,
    agentTier: agentPlan ? agentPlan.id : 'none',
    agentBudgetCents: agentPlan?.apiBudgetCents ?? 0,
    agentBudgetMicroUsd: agentPlan?.apiBudgetMicroUsd ?? 0,
    agentModel: agentPlan?.model ?? 'deepseek-flash',
    cloudSyncTier: syncPlan ? syncPlan.id : 'none',
    cloudSyncQuotaBytes: syncPlan?.quotaBytes ?? 0,
  };
}

export function quoteModularSelection(rawSelection: unknown): ModularQuote {
  const selection = validateModularSelection(rawSelection);
  const items: ModularQuote['items'] = [];
  const agentPlan = PREMIUM_AGENT_PLANS.find((p) => p.id === selection.agent);
  const syncPlan = PREMIUM_CLOUD_SYNC_PLANS.find((p) => p.id === selection.cloudSync);
  if (agentPlan) items.push({ id: agentPlan.id, name: agentPlan.name, priceCents: agentPlan.priceCents, category: 'agent' });
  if (syncPlan) items.push({ id: syncPlan.id, name: syncPlan.name, priceCents: syncPlan.priceCents, category: 'cloudSync' });
  const totalCents = items.reduce((sum, item) => sum + item.priceCents, 0);
  return {
    selection,
    items,
    totalCents,
    formattedMonthly: `${formatUsdCents(totalCents)}/mo`,
    entitlements: entitlementsForSelection(selection, totalCents > 0),
  };
}

export function getPremiumCatalog() {
  return {
    currency: 'usd',
    agentPlans: PREMIUM_AGENT_PLANS,
    cloudSyncPlans: PREMIUM_CLOUD_SYNC_PLANS,
  };
}
