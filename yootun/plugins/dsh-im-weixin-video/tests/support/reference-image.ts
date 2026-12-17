/** 上传测试使用真实可解码的单色 PNG，避免依赖外部样本。 */
import sharp from 'sharp'

/** 合规尺寸的图片，便于验证原始字节透传。 */
export const SAMPLE_IMAGE = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#456789' } })
  .png({ palette: true }).toBuffer()
