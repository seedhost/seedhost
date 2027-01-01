import { randomBytes } from 'node:crypto';

/** Byte counts describe one stage, not an estimate of time remaining. */
export type CloudStage = 'preparing' | 'packing' | 'checking-archive' | 'encrypting' | 'checking-encryption' |
  'uploading' | 'confirming' | 'downloading' | 'checking-download' | 'decrypting' | 'unpacking' | 'verifying' | 'restoring';

export interface CloudProgress {
  stage: CloudStage;
  doneBytes: number;
  totalBytes: number | null;
  percent: number | null;
  cancellable: boolean;
}

export interface CloudTransfer {
  signal?: AbortSignal;
  onProgress?: (progress: CloudProgress) => void;
}

export function reportTransfer(transfer: CloudTransfer | undefined, stage: CloudStage, doneBytes = 0,
  totalBytes: number | null = null, cancellable = true): void {
  if (!transfer) return;
  transfer.signal?.throwIfAborted();
  const percent = totalBytes ? Math.min(100, Math.floor(doneBytes * 100 / totalBytes)) : null;
  transfer.onProgress?.({ stage, doneBytes, totalBytes, percent, cancellable });
  transfer.signal?.throwIfAborted();
}

export interface CloudProgressEvent extends CloudProgress {
  type: 'cloud-sync-progress';
  direction: 'upload' | 'restore' | 'automatic';
  transferId: string;
  finished: boolean;
  cancelled?: true;
}

/** Only the explicit cancel control creates this outcome. Lost connections and account changes are failures. */
export class CloudTransferCancelled extends Error {
  constructor() { super('Cloud Sync cancelled. Your existing backups are unchanged.'); }
}

/** The desktop owns one transfer slot. Handles are scoped to that particular run, not the selected world. */
export class CloudTransfers {
  private current?: { controller: AbortController; event: CloudProgressEvent };
  constructor(private readonly emit?: (event: CloudProgressEvent) => void) {}

  private publish(event: CloudProgressEvent): void {
    // A closing window must not invalidate a successful upload.
    try { this.emit?.({ ...event }); } catch { /* The renderer is gone. */ }
  }

  get progress(): CloudProgressEvent | undefined { return this.current && { ...this.current.event }; }

  begin(direction: CloudProgressEvent['direction'], transferId = randomBytes(16).toString('hex')) {
    if (this.current) throw new Error('A Cloud Sync transfer is already in progress. Wait for it to finish.');
    const controller = new AbortController();
    const initial: CloudProgressEvent = { type: 'cloud-sync-progress', direction, transferId, stage: 'preparing',
      doneBytes: 0, totalBytes: null, percent: null, cancellable: true, finished: false };
    const slot = { controller, event: initial };
    this.current = slot;
    this.publish(initial);
    let last = Date.now();
    const onProgress = (progress: CloudProgress) => {
      if (this.current !== slot || controller.signal.aborted) return;
      const previous = slot.event;
      // Always report a stage boundary, a change in cancellation safety and the last bytes.
      const now = Date.now();
      if (previous.stage === progress.stage && previous.cancellable === progress.cancellable &&
          (progress.doneBytes === previous.doneBytes || (progress.percent !== 100 && now - last < 65))) return;
      last = now;
      slot.event = { ...initial, ...progress };
      this.publish(slot.event);
    };
    return {
      signal: controller.signal, onProgress,
      startRestore: () => {
        controller.signal.throwIfAborted();
        onProgress({ stage: 'restoring', doneBytes: 0, totalBytes: null, percent: null, cancellable: false });
      },
      finish: () => {
        if (this.current !== slot) return;
        this.current = undefined;
        this.publish({ ...slot.event, finished: true, cancellable: false,
          ...(controller.signal.reason instanceof CloudTransferCancelled ? { cancelled: true } : {}) });
      },
    };
  }

  cancel(id: string): { cancelled: boolean } {
    const slot = this.current;
    if (!slot || slot.event.transferId !== id || !slot.event.cancellable || slot.controller.signal.aborted) return { cancelled: false };
    slot.controller.abort(new CloudTransferCancelled());
    return { cancelled: true };
  }

  disconnect(): void {
    const slot = this.current;
    this.current = undefined;
    if (slot?.event.cancellable) slot.controller.abort(new Error('Cloud account changed. Try again.'));
  }
}
