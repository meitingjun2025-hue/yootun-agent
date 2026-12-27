---
description: "yootun 企业接入层：激活门禁与同源路由、yootun-access 设置 section，以及把用户层模型路由快照对齐到 bundle 的启动对账。"
kind: "package-reference"
---

# @yootun/dsh-client-ui-access

[English](README.md) | 中文

## 概述

yootun 企业接入层是双半插件（`yootun-ui-access`）：host 半持有 `yootun-access` 设置 namespace、同源激活路由与启动模型路由对账；client 半渲染全屏激活门禁与设置页区块并驱动激活写入序列。bundle patch 以 `yootun-access` 行挂载本插件；托管网关路由本身在 `@yootun/dsh-bundle-yootun` 的 `llm-pi-ai` 行（`providers.yootun`，OpenAI Responses 协议对接 `api.yootun.top/v1`，密钥每请求经 `MODELS_API_KEY` credential 解析）。

## Host 半职责

- **设置 schema**（`src/index.ts`）：`yootun-access` namespace 声明授权事实（`setupComplete`、`validationVersion`、`enabledPlugins`、`modelId`），全部 volatile 带默认值；client 半在激活序列中提交，门禁读回判定。
- **同源激活路由**（`src/route.ts`）：`POST /api/desktop/dofe/validate` 与 `POST /api/desktop/dofe/models` 以 Bearer Key 探测 TokenHub 目录端点（`GET https://api.yootun.top/v1/models`）——单端点完成 Key 核验并给出标准 `data[].id` 目录；期望 origin 在请求时读取，浏览器侧无跨域暴露。失败归入 client 表单渲染的编码原因。
- **启动模型路由对账**（`src/provider-route-sync.ts`）：初始装配稳定后，把用户层持有的 `llm-pi-ai` 行副本对齐到 bundle 层（见下节）。

## 启动对账

模型设置页保存与激活成功都会经 settings `mutate` 持久化实时提供方目录，这条路径把 `llm-pi-ai` 行的整行原始配置作为快照存进用户自己的 profile patch；profile patch 中同 id 的行整行替换 bundle 行的配置，不做深合并。升级前激活过的安装因此会在用户层留一份旧快照（缺 `defaultInput`、`api`/`baseURL` 过时等），bundle 对这条路由的任何后续修改都到不了这些安装。

对账在启动时补上这个缺口，每次启动一次。它从 `configEditor.configuration()` 读行级两层，用 `planProviderRouteSync` 计算对齐：bundle 声明的每个提供方条目整条取组合后的 bundle 值，唯独用户层保留自己的 `models` 列表；bundle 未声明的字段丢弃，用户自建的提供方（bundle 未声明）不动。无差异时不产生任何写入、不触发 Loader 重载；有差异时把对齐后的条目经 `configEditor.editRow` 写回——editRow 对未激活的行也能写，内部带文件锁、Loader 对账与失败回滚。读取在 `loader.await()` resolve 之后执行（装配已完整，与 settings 服务 legacy 迁移同款做法），不阻塞启动；`configEditor` 走可选注入，没有编辑器服务的组合照常启动本插件；任何失败只落一条错误日志——未处理异常在 `installFailLoud` 下是致命的。

## Client 半

client 半（`src/client/`）把整个 UI 挡在激活状态之后（`gate.tsx`），渲染调用同源路由的激活表单（`form.tsx`），并挂设置页区块。激活写入序列先提交托管密钥、再提交合并后的模型目录、最后提交授权事实，部分写入永远不可能在无可用密钥时解锁门禁。

## 配置

`yootun-access` section 即激活写入面（上述字段）；没有部署可调字段。路由声明（`providers.yootun`，含 `defaultInput`）属于 bundle patch，不是本插件的配置。

## 命令

```
pnpm --filter @yootun/dsh-client-ui-access build
pnpm --filter @yootun/dsh-client-ui-access test
```

node --test 段覆盖路由失败原因分类、门禁三态、激活写入序列、对账计划器，以及一条用真实 profile 目录 + 真实 ConfigEditor + 真实 patch 文件的集成用例（`llm-pi-ai` 行用 Config 宽松的探针替身承载；真实插件需要完整 llm 服务栈）。vitest 段在 jsdom 下覆盖 client 组件。

## 所属工单

归属启动对账实施单 [provider-route-sync.md](../../docs/1206/features/provider-route-sync.md)；接入层本身由迁移总纲批次 4 确立（实施单在 `docs/1110/` 目录）。
