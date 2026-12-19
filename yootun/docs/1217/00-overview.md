# 2026-12-17 实施单索引

| 实施单 | 范围 | 状态 |
|---|---|---|
| [微信汽车贴膜广告](features/weixin-video-film.md) | 模板 3，分两组收集七张参考图，生成 15 秒竖屏对比视频。 | Windows 分组收图和核对单验收通过，付费成片未实测 |
| [员工弹窗异步回填测试](features/employee-dialog-ci.md) | 系统管理工作台等待员工详情回填后再断言，避免阻断桌面打包。 | — |
| [微信视频参考图预处理](features/weixin-video-reference-images.md) | 三个模板共用上传前图片格式识别、尺寸校验和补边。 | — |
| [微信视频确认、重置与交付](features/weixin-video-recovery.md) | 失败换图、连续制作、首次欢迎、自动发片与原任务补发。 | — |
| [创作台真机整改与联机复验](features/creative-workbench-remediation.md) | 图片预览、复用、删除、参考图、Tools 接口与数据库对账 | 2026-12-19 用户复验通过，见[部署后验收](../1218/creative-workbench-acceptance.md) |
| [创作台逐图导航与参考图上传](features/creative-image-navigation.md) | 真机反馈：逐图选取、单一画布、图库作品名与模型、预览操作、参考图 | 2026-12-19 用户复验通过，见[部署后验收](../1218/creative-workbench-acceptance.md) |
