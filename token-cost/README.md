# @william-yang/dsh-token-cost

在 token 用量旁显示人民币金额的 DSH 插件。

- **每轮回答**的图标行（复制与分支按钮之间，同一行还有 `用量 xx tok`）：本轮金额，如 `¥0.0174`；点开看该轮所用模型和输入 / 缓存读取 / 缓存写入 / 输出各档的 token 数与费用。
- **输入框上方**的统计胶囊行（`xx tok` 旁）：整个会话的累计金额；点开看每个模型的累计费用。
- 明细底部会显示本轮价格匹配了多少个 DSH 已配置模型、其中多少来自在线目录、多少使用内置价目表。

窄屏（≤480px）时金额胶囊和宿主的用量胶囊一样收成图标。

## 金额怎么算

```
费用(USD) = 未缓存输入 × 输入单价 + 缓存读取 × 缓存读取单价
          + 缓存写入 × 缓存写入单价 + 输出 × 输出单价      （单价均为每百万 token）
费用(CNY) = 费用(USD) × 汇率
```

- 数据来自 Host 的 `tokenCostUsage` 会话投影：按 `assistant/message` / `assistant/attempt` 事件中提供方上报的 usage，按「提供方 + 模型」分别记账。与 DSH 0.4 自带的 `tokenUsage` 投影同口径：同一未结束尝试内的重复 usage 样本按最后一次替换，带 `finish` 的失败尝试或 `llm/retry-started` 会关闭替换槽位，之后同一轮步骤的尝试继续累加。每轮、每模型都是精确归属，不按当前模型猜。
- 失败的请求尝试（`assistant/attempt`）也计入，因为提供方已经计费；0.4 的 `tokenCostUsage` 投影状态版本为 3，旧版本会从会话日志重新折叠。
- 子 agent 的 token 记在子会话自己的日志里，不计入父轮次；在子会话界面里看它自己的金额。
- 投影总量与 DSH 自带的 `tokenUsage` 投影逐档一致（已在 0.4.0-rc.1 上核对）。

## 按 DSH 已配置模型自动获取单价

Host 用 DSH 的 LLM 服务（`ctx.llm.listProviders()` / `listModels()`）读取当前可路由的模型，再拿这份清单去查询 [models.dev](https://models.dev) 的公开模型价目接口（`GET https://models.dev/api.json?type=all`，包含文本、图像等全部类型）。

- 在线价格按模型家族选择 `models.dev` 的**厂商官方条目**：例如 `gpt-*` 取 `openai`、`claude-*` 取 `anthropic`、`gemini-*` 取 `google`。自定义网关叫 `lanxaing-gpt` 也不会改变厂商价；配置项的 provider id 只在无法按模型名确定厂商时作为回退。
- 先精确匹配模型 id。仅对明确的推理档位后缀做一次或多次回退：`-thinking`、`-xhigh`、`-max`、`-high`、`-medium`、`-low`、`-minimal`（例如 `claude-opus-5-5-thinking` 取 `claude-opus-5-5` 的价）。**不做前缀或相似名猜价**，`gpt-6.2-astra-preview` 不会借用 `gpt-6.2-astra` 的价。
- 在线查到的价以 `provider/model` 键写进配置响应的价格表，覆盖同一路由的内置快照，但不影响其他路由共用同一模型 id。
- 在线目录没有匹配时，退回 `prices.json`（先 `provider/model`，再模型 id）。仍然没有就显示 `¥--`，明细列出「未配置单价：provider/model」；它不计入合计，部分可计价时合计前加 `≈`。
- 在线目录每 6 小时刷新一次，用 ETag 条件请求；Host 每小时检查是否到期。失败时沿用上一次成功的目录（再从内置快照兜底），10 分钟后可重试。新配置一个模型后，页面（每 5 分钟重新读取配置）或刷新页面即可看到新模型的单价。
- `prices.json` 是按 DSH 随附 pi-ai 目录生成的离线快照，再合并 `prices.overrides.json`。目录升级删掉的旧模型会保留在快照里，旧会话不会突然失去价格。`prices.overrides.json` 用于 pi-ai 目录漏收或名称不同的官方价，以及 models.dev 没有合适条目的图像模型。

`/api/token-cost/config` 的 `pricing` 字段返回本轮匹配的出处：`fetchedAt`、`stale`、`error`、`total/live/snapshot/missing` 计数，以及逐路由的 `priceSource`、匹配到的厂商/模型和更新时间。未配置可路由模型时不会请求 models.dev。

如果某个自定义模型名（例如网关自己的别名）不在 models.dev 里，可以手工加价。用 `prices.overrides.json` 的 `models` 补四条单价，重新生成 `prices.json`，Host 会按文件修改时间重载，刷新页面生效（在线目录若已有该 id 的官方定价，仍以在线价为准）：

```json
"my-proxy-model": { "input": 0.5, "output": 1.5, "cacheRead": 0.05, "cacheWrite": 0 }
```

- Host 按文件修改时间重载 `prices.json`，保存后刷新页面即可生效。

重新生成价目表（在 DSH 会话的 shell 里运行）：

```sh
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/generate-prices.mjs
```

## 汇率

- Host 请求公开汇率接口：主用 `open.er-api.com`，失败回退 `frankfurter.dev`；都失败时沿用上一次成功值，从未成功过则用内置的 6.7。
- 缓存 7 天，Host 每小时检查一次，到期自动刷新；打开着的页面每 5 分钟重新读取一次 Host 配置（包括汇率和模型价），所以不依赖刷新页面。
- 明细底部显示当前汇率、更新时间和数据来源；汇率不可用时明确标注「按默认值估算」。
- 汇率只在显示时换算，不写回会话日志；历史轮次按当前汇率和当前价目表重算。

## 已知边界

- 金额是估算：models.dev 汇总各厂商公开定价，是社区目录而不是供应商账单 API，可能晚于或不同于官方账单；不含中转/代理的折扣或加价、税费与最低消费。最终以供应商账单为准。
- **阶梯价**：models.dev 的部分模型有上下文长度阶梯价（如超过 272K 后涨价）。DSH 的 usage 没有逐请求的上下文档位，本插件按基础档计算，长上下文会低估。
- 没有条目的模型不会猜价，显示 `¥--`；该模型不计入合计，有部分可计价时合计前加 `≈`。
- **图像模型**：官方对文本输入、图像输入、图像输出分别计价；DSH 的 usage 不区分输入里的文本与图片，所以这里按文本输入（$5）和图像输出（$30）计，图像输入档（$8 / 缓存 $2）未单独计。
- **DeepSeek**：采用标准（高峰）价；官方在低峰时段（UTC 16:30–00:30，北京 00:30–08:30）为半价，本插件暂未按时间区分。
- 首次在旧会话打开时，投影会从整份日志冷算一次，长会话可能有短暂延迟。
- 单价和汇率变化后，旧轮次的金额会随刷新变化；这是「按当前口径重算」，不是历史账单。

## 结构

| 文件 | 作用 |
|---|---|
| `index.js` | Host：注册 `tokenCostUsage` 会话投影，读取 DSH 模型列表并取 models.dev 价目，提供 `GET /api/token-cost/config`（价目表 + 汇率），每周刷新汇率 |
| `pricing.js` | 价目查询：models.dev 归一化、厂商匹配、后缀别名、在线价覆盖与出处 |
| `client.js` | 浏览器：两个金额胶囊与明细弹层，每 5 分钟重读 Host 配置 |
| `prices.json` | 生成的离线价目表（182 个模型），Host 读取的兜底文件 |
| `prices.overrides.json` | 手工维护的官方价，合并时覆盖目录同名条目 |
| `scripts/generate-prices.mjs` | 从随附 pi-ai 目录 + overrides 重新生成 `prices.json` |
| `test/` | 价目匹配单元测试和 Host 路由集成测试（`npm test`） |

## 安装

```sh
dsh plugin --profile <profile> add @william-yang/dsh-token-cost
```

也可以让 DSH 中的 Agent 通过 `plugin_manager` 安装这个包。安装后刷新页面，打开任意已有会话即可看到两个金额胶囊。

## 兼容性

支持 DSH 0.4.x（在 0.4.0-rc.1 上验证）；DSH 0.3.x 请使用 1.2.0。若 Host 日志出现 `token-cost:` 前缀的告警，通常是投影注册或价目表读取失败；客户端会退回内置价目表和默认汇率，仍可显示主要模型的金额。
