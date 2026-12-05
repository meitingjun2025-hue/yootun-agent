/**
 * 测试用 AES-128-ECB 加解密（设计规格 5.12 的 `weixin-crypto.ts`）：与平台一
 * 致的 PKCS#7 填充、分片无关的整段加解密，供媒体用例（工单 M2）构造密文与
 * 校验分片长度。实现与 `weixin-api.mjs` 参考实现的 `aes-128-ecb` 用法逐项一致。
 * @module
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/** One AES block in bytes. */
export const AES_BLOCK_BYTES = 16

/**
 * The ciphertext size one plaintext of `size` bytes fills to under PKCS#7
 * (always at least one padding byte, so empty input fills to one block).
 * @param size - the plaintext size in bytes.
 * @returns the padded ciphertext size in bytes.
 */
export function aesEcbPaddedSize(size: number): number {
  return Math.ceil((size + 1) / AES_BLOCK_BYTES) * AES_BLOCK_BYTES
}

/**
 * Encrypt one plaintext with AES-128-ECB (node adds PKCS#7 padding).
 * @param plain - the plaintext bytes.
 * @param key - the 16-byte key.
 * @returns the ciphertext.
 */
export function encryptAesEcb(plain: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plain), cipher.final()])
}

/**
 * Decrypt one AES-128-ECB ciphertext (node strips the PKCS#7 padding).
 * @param cipher - the ciphertext bytes.
 * @param key - the 16-byte key.
 * @returns the plaintext.
 */
export function decryptAesEcb(cipher: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(cipher), decipher.final()])
}

/**
 * One fresh random 16-byte key, the size every media AES key uses.
 * @returns the key bytes.
 */
export function randomAesKey(): Buffer {
  return randomBytes(AES_BLOCK_BYTES)
}
