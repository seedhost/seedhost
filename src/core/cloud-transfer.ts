/** Byte counts are for one stage, not a pretend estimate of how much time remains. */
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
