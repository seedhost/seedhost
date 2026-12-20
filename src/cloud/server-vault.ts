// Server-side key store for SeedHost Cloud: group and device private keys are sealed with AES-256-GCM under a key
// that lives only in the service's environment file (never in the data folder), so a copy of the data folder alone
// cannot impersonate a group.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { IdentityVault } from '../core/identity-store.js';

const MAGIC = Buffer.from('SHV1');

export function createServerVault(hexKey: string): IdentityVault {
  if (!/^[a-f0-9]{64}$/i.test(String(hexKey ?? ''))) throw new Error('SEEDHOST_CLOUD_VAULT_KEY must be 64 hex characters (32 random bytes).');
  const key = Buffer.from(hexKey, 'hex');
  return {
    encrypt(value: string): Buffer {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(MAGIC);
      const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
    },
    decrypt(sealed: Buffer): string {
      if (sealed.length < 4 + 12 + 16 || !sealed.subarray(0, 4).equals(MAGIC)) throw new Error('Not a SeedHost Cloud sealed key');
      const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(4, 16));
      decipher.setAAD(MAGIC);
      decipher.setAuthTag(sealed.subarray(16, 32));
      return Buffer.concat([decipher.update(sealed.subarray(32)), decipher.final()]).toString('utf8');
    },
  };
}
