import crypto from 'crypto';
import { loadServerEnv } from './env.js';

loadServerEnv();

let warnedFallback = false;

const getEncryptionKey = (): Buffer => {
  const rawKey = process.env.ENCRYPTION_KEY;
  if (!rawKey) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CRITICAL: ENCRYPTION_KEY environment variable must be configured in production.');
    }
    if (!warnedFallback) {
      warnedFallback = true;
      console.warn('[AdminZero Crypto] WARNING: ENCRYPTION_KEY not set; using development fallback key.');
    }
  }
  return crypto
    .createHash('sha256')
    .update(rawKey || 'default-fallback-insecure-key-32-chars')
    .digest();
};

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const ENCRYPTED_FORMAT_REGEX = /^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/i;

export function isEncrypted(value: string): boolean {
  return typeof value === 'string' && ENCRYPTED_FORMAT_REGEX.test(value.trim());
}

export function encrypt(text: string): string {
  if (!text) return '';
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv) as crypto.CipherGCM;
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return iv.toString('hex') + ':' + authTag + ':' + encrypted;
}

export function decrypt(cipherText: string): string {
  if (!cipherText) return '';
  const parts = cipherText.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted text format');
  }
  const [ivHex, authTagHex, encryptedHex] = parts;
  const key = getEncryptionKey();
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const encrypted = Buffer.from(encryptedHex, 'hex');
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv) as crypto.DecipherGCM;
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(encrypted, undefined, 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

/**
 * Decrypts AES-256-GCM ciphertext if formatted as iv:authTag:cipher, otherwise returns raw value
 * for backward compatibility with legacy plaintext values.
 */
export function decryptIfEncrypted(value: string): string {
  if (!value) return '';
  return isEncrypted(value) ? decrypt(value.trim()) : value;
}
