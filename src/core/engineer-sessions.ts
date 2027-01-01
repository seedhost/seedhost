import { AgenticHelper, type AgentActionProposal, type AgentUiMessage, type EngineerStream } from './agentic-helper.js';
import type { SeedHostApplication } from './application.js';
import { EngineerHistory } from './engineer-history.js';
import type { IdentityVault } from './identity-store.js';
import type { PremiumClient } from './premium-client.js';

type Selection = ReturnType<SeedHostApplication['getEngineerSelection']>;
type Account = Awaited<ReturnType<PremiumClient['getEngineerAccount']>>;
interface Workspace {
  key: string;
  serverId: string | null;
  helper: AgenticHelper;
  archive?: EngineerHistory;
  history: Account['mode'] | 'unavailable' | 'memory';
  guard: () => Promise<void>;
  current: () => boolean;
  busy: boolean;
}

const changed = () => new Error('The world or account changed. Open Server Engineer again for the intended world.');
const display = (p: AgentActionProposal): AgentActionProposal => ({ ...p, args: {} });
const message = (m: AgentUiMessage) => ({ ...m, ...(m.proposals ? { proposals: m.proposals.map(display) } : {}) });

/** The renderer cannot supply a filename, account, history, proposed command or replacement text. Only
 * the current world gets a live helper. A switch retires all approval and Undo rights, even on return. */
export class EngineerSessions {
  private workspace?: Workspace;
  private opening?: { key: string; task: Promise<Workspace> };
  private revision = 0;

  constructor(private readonly app: SeedHostApplication, private readonly premium: PremiumClient,
    private readonly root: string, private readonly vault: IdentityVault | null) {}

  private async bind(expected?: string | null): Promise<Workspace> {
    const epoch = this.premium.accountGeneration;
    const selection = this.app.getEngineerSelection();
    if (expected !== undefined && selection.serverId !== expected) throw changed();
    const current = () => {
      const next = this.app.getEngineerSelection();
      return epoch === this.premium.accountGeneration && selection.epoch === next.epoch &&
        selection.serverId === next.serverId && selection.game === next.game;
    };
    const account = await this.premium.getEngineerAccount();
    if (!current()) throw changed();
    const key = JSON.stringify([account.key, epoch, selection.serverId, selection.game, selection.epoch]);
    if (this.workspace?.key === key) return this.workspace;
    if (this.opening?.key === key) return this.opening.task;
    const revision = ++this.revision;
    this.workspace?.helper.resetConversation();
    this.workspace = undefined;
    const task = this.open(key, account, selection, () => revision === this.revision && current());
    this.opening = { key, task };
    try { return await task; }
    finally { if (this.opening?.task === task) this.opening = undefined; }
  }

  private async open(key: string, account: Account, { serverId, game }: Selection, current: () => boolean) {
    const guard = async () => {
      if (!current()) throw changed();
      const now = await this.premium.getEngineerAccount({ localCheck: true });
      if (now.key !== account.key || !current()) throw changed();
    };
    let archive: EngineerHistory | undefined;
    let history: Workspace['history'] = 'memory';
    let saved: AgentUiMessage[] = [];
    if (this.vault && serverId) {
      try {
        archive = new EngineerHistory(this.root, this.vault, { owner: account.key, serverId, game });
        saved = await archive.read();
        history = account.mode;
      } catch { archive = undefined; history = 'unavailable'; }
    }
    await guard();
    const helper = new AgenticHelper(this.app, this.premium, { current, serverId, saved });
    const workspace: Workspace = { key, helper, serverId, history, archive, guard, current, busy: false };
    this.workspace = workspace;
    return workspace;
  }

  async getState() {
    const work = await this.bind();
    if (!work.current()) throw changed();
    const state = work.helper.getState();
    return { ...state, serverId: work.serverId, history: work.history,
      messages: state.messages.map(message), pendingProposals: state.pendingProposals.map(display) };
  }

  private async change<T>(expected: string | null | undefined, action: (helper: AgenticHelper) => T | Promise<T>,
    save: 'save' | 'skip' | 'clear' = 'save'): Promise<T> {
    const work = await this.bind(expected);
    if (!work.current()) throw changed();
    if (work.busy) throw new Error('Wait for the current request to finish.');
    work.busy = true;
    try {
      if (save === 'clear') await work.archive?.clear(work.guard);
      const value = await action(work.helper);
      if (!work.current()) throw changed();
      if (work.archive && save === 'save') {
        try { await work.archive.replace(work.helper.getState().messages, work.guard); }
        catch {
          // A history error must not suggest retrying a change that already happened.
          work.history = 'unavailable';
          work.archive = undefined;
        }
      }
      await work.guard();
      return value;
    } finally { work.busy = false; }
  }

  sendUserMessage(prompt: string, stream?: EngineerStream, expected?: string | null) {
    return this.change(expected, async helper => {
      const result = await helper.sendUserMessage(prompt, stream);
      return { ...result, reply: message(result.reply) };
    });
  }
  setAutoApproveSafeFixes(enabled: boolean, expected?: string | null) {
    return this.change(expected, helper => helper.setAutoApproveSafeFixes(enabled), 'skip');
  }
  resetConversation(expected?: string | null) {
    return this.change(expected, helper => {
      helper.resetConversation();
      helper.setAutoApproveSafeFixes(false);
    }, 'clear');
  }
  approveProposal(id: string, options: { stopAndRestartIfRunning?: boolean } = {}) {
    return this.change(undefined, async helper => display(await helper.approveProposal(id, options)));
  }
  rejectProposal(id: string) {
    return this.change(undefined, helper => display(helper.rejectProposal(id)));
  }
  undoProposal(id: string) {
    return this.change(undefined, async helper => display(await helper.undoProposal(id)));
  }
}
