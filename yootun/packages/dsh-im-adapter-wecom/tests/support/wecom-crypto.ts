/**
 * 测试用媒体加密：按平台服务媒体的方式做 AES-256-CBC（key = aeskey 前 32 字节，
 * IV = aeskey 前 16 字节），明文按 PKCS#7 填充到 32 字节的倍数——平台解密端
 * 手动去填充（Node 自动去填充只接受 16 字节块），加密端自行填充。
 * @module
 */
import { createCipheriv } from 'node:crypto'

/** The plaintext block size the platform pads media to. */
export const WECOM_MEDIA_BLOCK_SIZE = 32

/**
 * Encrypt media bytes the way the platform serves them.
 * @param plaintext - the clear bytes.
 * @param aeskey - the per-URL key material (at least 32 bytes; key = first 32, IV = first 16).
 * @returns the ciphertext, PKCS#7-padded to a multiple of 32 bytes.
 */
export function encryptWecomMedia(plaintext: Buffer, aeskey: Buffer): Buffer {
  if (aeskey.length < 32) throw new TypeError(`wecom test aeskey needs at least 32 bytes, got ${aeskey.length}`)
  const padding = WECOM_MEDIA_BLOCK_SIZE - (plaintext.length % WECOM_MEDIA_BLOCK_SIZE)
  const padded = Buffer.concat([plaintext, Buffer.alloc(padding, padding)])
  const cipher = createCipheriv('aes-256-cbc', aeskey.subarray(0, 32), aeskey.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()])
}
