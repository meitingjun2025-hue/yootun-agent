/**
 * 接入点校验与协议常量（设计规格 4.1）。业务插件不得 import 适配器包（设计
 * 规格第 2 节的依赖方向），因此接入点信任规则在本插件持有一份同构实现——两
 * 份实现都是设计规格 §4.1 的逐条转写，升级核对点随 upstream-sync 的 IM 附录。
 * 协议常量（`bot_type`、客户端版本编码）是协议规定，不是可部署变化的量。
 * @module
 */

/** 扫码申请的 `bot_type`（dsh-im 参考实现的 `DEFAULT_BOT_TYPE`）。 */
export const WEIXIN_BOT_TYPE = '3'

/** `iLink-App-ClientVersion` 请求头的十进制值。 */
export const WEIXIN_CLIENT_VERSION = (2 << 16) | (4 << 8) | 6

/**
 * Whether `hostname` is a weixin iLink host: `weixin.qq.com`, `*.weixin.qq.com`,
 * `wechat.com` or `*.wechat.com` (case-insensitive, trailing dot ignored).
 * @param hostname - the host name of a URL.
 * @returns whether the host is trusted for iLink traffic.
 */
export function isWeixinHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, '')
  return normalized === 'weixin.qq.com' || normalized.endsWith('.weixin.qq.com')
    || normalized === 'wechat.com' || normalized.endsWith('.wechat.com')
}

/**
 * Normalize one iLink base URL and reject anything outside the trust rules of
 * design spec §4.1: https, a weixin host, no port other than 443, no user
 * credentials, no query or hash, and a path that ends in `/` (a missing
 * trailing slash is added). Endpoint paths are appended to the normalized
 * string, so a base URL that carried a query would corrupt every request —
 * hence the explicit refusal.
 * @param value - the base URL to normalize.
 * @returns the normalized base URL (trailing slash).
 * @throws Error describing the violated rule when the URL is not trusted.
 */
export function normalizeWeixinBaseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch (cause: unknown) {
    throw new Error(`weixin: the base URL ${JSON.stringify(value)} is not a valid URL`, { cause })
  }
  if (url.protocol !== 'https:') {
    throw new Error(`weixin: the base URL must use https:// (got ${url.protocol})`)
  }
  if (!isWeixinHost(url.hostname)) {
    throw new Error(`weixin: the base URL must be on a weixin.qq.com or wechat.com host (got ${url.hostname})`)
  }
  if (url.port !== '' && url.port !== '443') {
    throw new Error(`weixin: the base URL must not carry a port other than 443 (got ${url.port})`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('weixin: the base URL must not carry user credentials')
  }
  if (url.search !== '' || url.hash !== '') {
    throw new Error('weixin: the base URL must not carry a query or a fragment')
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.toString()
}
