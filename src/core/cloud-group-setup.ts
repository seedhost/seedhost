// "Keep in SeedHost Cloud": the owner's one click (docs/cloud-groups.md). Electron-free orchestration:
// check the plan, pick the address name from the world name, invite SeedHost Cloud into the group (an invitation only
// that device can use), approve it as the PC that keeps the group online, and wait until it serves the group.
import { groupAddress } from '../premium/cloud-inventory.js';
import type { PremiumClient } from './premium-client.js';

export type CloudSetupStep = 'checking' | 'inviting' | 'moving' | 'serving';

export interface CloudGroupResult {
  group: string; label: string; address: string; state: 'moving' | 'serving' | 'failed'; error: string | null;
  cloudBytes: number; revisions: number; pendingUpload: boolean; problem: string | null;
}

export interface CloudSetupDeps {
  premium: Pick<PremiumClient, 'accountGeneration' | 'cloudGroups' | 'suggestCloudAddress' | 'startCloudGroup'>;
  group: string;
  worldName: string;
  /** An invitation for this group that only `device` can redeem. */
  invite: (device: string) => Promise<string | { code: string }>;
  /** The owner approves `device` to keep the group online (Address + hand-offs). */
  approve: (device: string) => Promise<unknown>;
  onProgress?: (step: CloudSetupStep) => void;
  pollMs?: number;
  timeoutMs?: number;
}

/** Errors the owner's approval may hit only because SeedHost Cloud hasn't asked yet; anything else stops the setup. */
const NOT_ASKED_YET = /not asking to keep this group online|is moving to [^;]+PC; try again/i;

export class CloudSetupError extends Error {
  constructor(message: string, readonly requiredAddon?: string) { super(message); this.name = 'CloudSetupError'; }
}

export async function keepGroupInCloud(deps: CloudSetupDeps): Promise<CloudGroupResult> {
  const generation = deps.premium.accountGeneration;
  const checkAccount = () => {
    if (deps.premium.accountGeneration !== generation) {
      throw new CloudSetupError('Your account changed. Check this group on the original account before trying again.');
    }
  };
  const pollMs = deps.pollMs ?? 1500;
  const deadline = Date.now() + (deps.timeoutMs ?? 15 * 60_000);
  const wait = () => new Promise(resolve => setTimeout(resolve, pollMs));
  const step = (s: CloudSetupStep) => deps.onProgress?.(s);
  const mine = async () => {
    checkAccount();
    const info = await deps.premium.cloudGroups();
    checkAccount();
    if (!/^[a-f0-9]{64}$/.test(info.cloudDevice)) throw new CloudSetupError('SeedHost Cloud could not identify the group home. Try again later.');
    const matches = info.groups.filter(g => g.group === deps.group);
    const current = matches[0];
    if (matches.length > 1 || (current && !['moving', 'serving', 'failed'].includes(current.state)) ||
        (current?.state === 'serving' && !groupAddress(current.address, current.label))) {
      throw new CloudSetupError('SeedHost Cloud could not confirm the group. Check its status before trying again.');
    }
    if (current?.state === 'moving' && current.problem) throw new CloudSetupError(current.problem);
    return { info, current };
  };

  step('checking');
  let { info, current } = await mine();
  if (current?.state === 'serving') { step('serving'); return current; }
  if (!info.entitled) throw new CloudSetupError('Keeping a group online in SeedHost Cloud needs Cloud Sync. Add 15 GB ($2.50/mo) or 50 GB ($5.00/mo) in Premium.', 'cloudSync');
  const device = info.cloudDevice;

  if (current?.state !== 'moving') {
    step('inviting');
    checkAccount();
    const { label } = await deps.premium.suggestCloudAddress(deps.worldName);
    checkAccount();
    const made = await deps.invite(device);
    checkAccount();
    const code = typeof made === 'string' ? made : made.code;
    const accepted = await deps.premium.startCloudGroup(code, label);
    checkAccount();
    if (accepted?.cloudDevice !== device || accepted.group?.group !== deps.group) {
      throw new CloudSetupError('SeedHost Cloud could not confirm the group or device. Check the group status before trying again.');
    }
  }

  step('moving');
  let approved = false;
  for (;;) {
    checkAccount();
    if (Date.now() > deadline) throw new CloudSetupError('The move is taking longer than expected. Check the group status before trying again.');
    if (!approved) {
      try { await deps.approve(device); approved = true; }
      catch (error) {
        if (!NOT_ASKED_YET.test(String((error as Error)?.message))) {
          // The answer can land and the move finish before the status read behind it. Ask Cloud before failing.
          const now = await mine().catch(() => null);
          if (now?.current?.state !== 'serving') throw error;
        }
      }
    }
    ({ info, current } = await mine());
    if (info.cloudDevice !== device) throw new CloudSetupError('The cloud device changed. Check the group status before trying again.');
    if (!info.entitled && !approved) throw new CloudSetupError('Cloud Sync is no longer active. Check the group status before trying again.', 'cloudSync');
    if (current?.state === 'serving') { step('serving'); return current; }
    if (!current || current.state === 'failed') {
      throw new CloudSetupError(current?.error ?? 'SeedHost Cloud could not confirm the move. Check the group status before trying again.');
    }
    await wait();
  }
}
