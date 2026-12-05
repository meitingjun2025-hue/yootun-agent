/**
 * 媒体准备测试骨架（工单 M2 落地）：大小校验、三步上传请求序列（`getuploadurl`
 * 体字段、分片密文长度与 `content-length`、`x-encrypted-param`）、上传地址校验
 * 拒绝、入站解密（三种密钥编码）、TTL 过期 404、越界 index 404、下载 host 校验
 * （设计规格 5.9 / 4.5）。
 * 运行：`pnpm --filter @yootun/cordis-plugin-im-adapter-weixin test`。
 */
import { test } from 'node:test'

test('media upload, download and the internal route behave per the contract', { skip: '工单 M2 落地' }, () => {})
