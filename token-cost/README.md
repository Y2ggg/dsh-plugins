# @william-yang/dsh-token-cost

在 token 用量旁显示人民币金额的 DSH 插件。

- **每轮回答**的图标行（复制与分支按钮之间，同一行还有 `用量 xx tok`）：本轮金额，如 `¥0.0174`；点开看该轮所用模型和输入 / 缓存读取 / 缓存写入 / 输出各档的 token 数与费用。
- **输入框上方**的统计胶囊行（`xx tok` 旁）：整个会话的累计金额；点开看每个模型的累计费用。

窄屏（≤480px）时金额胶囊和宿主的用量胶囊一样收成图标。

## 金额怎么算

```
费用(USD) = 未缓存输入 × 输入单价 + 缓存读取 × 缓存读取单价
          + 缓存写入 × 缓存写入单价 + 输出 × 输出单价      （单价均为每百万 token）
费用(CNY) = 费用(USD) × 汇率
```

- 数据来自 Host 的 `tokenCostUsage` 会话投影：按 `assistant/message` / `assistant/attempt` 事件中提供方上报的 usage，按「提供方 + 模型」分别记账；同一步骤的重复上报做替换而不是累加。每轮、每模型都是精确归属，不按当前模型猜。
- 失败的请求尝试（`assistant/attempt`）也计入，因为提供方已经计费。
- 子 agent 的 token 记在子会话自己的日志里，不计入父轮次；在子会话界面里看它自己的金额。
- 投影总量与 DSH 自带的 `tokenUsage` 投影逐档一致（开发时已核对）。

## 单价表

`prices.json` 是 USD / 每百万 token 的价目表，键为模型 id；也可以写 `provider/model` 覆盖某个提供方的特定模型。

- 由 `scripts/generate-prices.mjs` 生成：先取 DSH 随附的 pi-ai 第一方模型目录，再合并 `prices.overrides.json`（后者优先）。当前共 151 个模型；目录遗漏或命名不同的模型，在 overrides 中补有各自官方价的显式条目。
- **不做同族/前缀猜价**：只按模型 id 精确匹配。某个模型没有条目时显示 `¥--`，明细里列出「未配置单价：provider/model」，而不是套用相近模型的单价。
- 目录没有的模型（例如新加的自定义中转模型）把四条单价加进 `prices.overrides.json` 的 `models` 即可，重新生成或直接改 `prices.json` 保存后刷新页面生效：

```json
"my-proxy-model": { "input": 0.5, "output": 1.5, "cacheRead": 0.05, "cacheWrite": 0 }
```

- Host 按文件修改时间重载 `prices.json`，保存后刷新页面即可生效。
- 已登记的官方价（USD / 百万 token，Standard 档）：

| 模型 | 输入 | 缓存读取 | 缓存写入 | 输出 |
|---|---:|---:|---:|---:|
| `gpt-6.2-astra` | 8.00 | 0.40 | 10.00 | 40.00 |
| `gpt-6.2-sol` | 2.00 | 0.10 | 2.50 | 10.00 |
| `gpt-image-2.5/2.6-flare/sunburst` | 5.00 | 1.25 | — | 30.00 |
| `claude-fable-5-2` | 8.00 | 0.20 | 10.00 | 40.00 |
| `claude-opus-5-5(-thinking)` | 4.00 | 0.20 | 5.00 | 20.00 |
| `gemini-4-argon(-high)` / `gemini-4-carbon` | 2.00 | 0.10 | — | 10.00 |
| `gemini-4-hydrogen` | 1.50 | 0.075 | — | 7.50 |
| `gemini-4-neon` | 3.00 | 0.15 | — | 15.00 |
| `deepseek-flash` | 0.30 | 0.006 | — | 1.20 |
| `deepseek-v4-pro` | 1.32 | 0.044 | — | 3.96 |

重新生成价目表（在 DSH 会话的 shell 里运行）：

```sh
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/generate-prices.mjs
```

## 汇率

- Host 请求公开汇率接口：主用 `open.er-api.com`，失败回退 `frankfurter.dev`；都失败时沿用上一次成功值，从未成功过则用内置的 6.7。
- 缓存 7 天，Host 每小时检查一次，到期自动刷新；打开着的页面每周也会重新读取一次，所以不依赖刷新页面。
- 明细底部显示当前汇率、更新时间和数据来源；汇率不可用时明确标注「按默认值估算」。
- 汇率只在显示时换算，不写回会话日志；历史轮次按当前汇率和当前价目表重算。

## 已知边界

- 金额是估算：价目表是官方目录价，不含中转/代理的折扣或加价、税费与最低消费。
- 没有条目的模型不会猜价，显示 `¥--`；该模型不计入合计，有部分可计价时合计前加 `≈`。
- **图像模型**：官方对文本输入、图像输入、图像输出分别计价；DSH 的 usage 不区分输入里的文本与图片，所以这里按文本输入（$5）和图像输出（$30）计，图像输入档（$8 / 缓存 $2）未单独计。
- **DeepSeek**：采用标准（高峰）价；官方在低峰时段（UTC 16:30–00:30，北京 00:30–08:30）为半价，本插件暂未按时间区分。
- **Gemini 4 Argon / Carbon**：采用 2026-11-30 前的发布价（$2 / $10）；官方自 2026-12-01 起翻倍为 $4 / $20，届时应更新 `prices.overrides.json` 并重新生成。
- 首次在旧会话打开时，投影会从整份日志冷算一次，长会话可能有短暂延迟。
- 单价和汇率变化后，旧轮次的金额会随刷新变化；这是「按当前口径重算」，不是历史账单。

## 结构

| 文件 | 作用 |
|---|---|
| `index.js` | Host：注册 `tokenCostUsage` 会话投影（按提供方/模型精确记账），提供 `GET /api/token-cost/config`（价目表 + 汇率），每周刷新汇率 |
| `client.js` | 浏览器：两个金额胶囊与明细弹层，读取 `tokenCostUsage` 投影 |
| `prices.json` | 生成的价目表（151 个模型），Host 实际读取的文件 |
| `prices.overrides.json` | 手工维护的官方价，合并时覆盖目录同名条目 |
| `scripts/generate-prices.mjs` | 从随附 pi-ai 目录 + overrides 重新生成 `prices.json` |

## 安装

```sh
dsh plugin --profile <profile> add @william-yang/dsh-token-cost
```

也可以让 DSH 中的 Agent 通过 `plugin_manager` 安装这个包。安装后刷新页面，打开任意已有会话即可看到两个金额胶囊。

## 兼容性

支持 DSH 0.3.x（开发时在 0.3.0-rc.4 上验证）。若 Host 日志出现 `token-cost:` 前缀的告警，通常是投影注册或价目表读取失败；客户端会退回内置价目表和默认汇率，仍可显示主要模型的金额。
