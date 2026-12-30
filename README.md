# DeepSeek Harness plugins

由 [william-yang](https://github.com/Y2ggg) 维护的 DeepSeek Harness（DSH）插件。

项目主页：<https://y2ggg.github.io/dsh-plugins/>

| 插件 | 功能 | npm |
| --- | --- | --- |
| [attention-notify](./attention-notify/README.md) | 任务完成、出错或等待你处理时提醒 | [@william-yang/dsh-attention-notify](https://www.npmjs.com/package/@william-yang/dsh-attention-notify) |
| [session-deleter](./session-deleter/README.md) | 从侧边栏永久删除本机会话并清理派生数据，提供 `session_delete` 与 `session_cleanup` 工具 | [@william-yang/dsh-session-deleter](https://www.npmjs.com/package/@william-yang/dsh-session-deleter) |
| [session-search](./session-search/README.md) | 搜索当前会话完整日志并跳转到命中位置 | [@william-yang/dsh-session-search](https://www.npmjs.com/package/@william-yang/dsh-session-search) |
| [token-cost](./token-cost/README.md) | 在 token 用量旁显示估算的人民币费用与明细 | [@william-yang/dsh-token-cost](https://www.npmjs.com/package/@william-yang/dsh-token-cost) |
| [workspace-status](./workspace-status/README.md) | 在窗口底部汇总各工作区的运行中、待处理和未读会话 | [@william-yang/dsh-workspace-status](https://www.npmjs.com/package/@william-yang/dsh-workspace-status) |

## 安装

在已安装 `dsh` CLI 的环境里安装插件的 npm 包：

```sh
dsh plugin --profile <profile> add @william-yang/dsh-session-search
```

把包名换成上表中的其他名称即可安装对应插件。也可以让 DSH 中的 Agent 通过 `plugin_manager` 安装这个包。

## 项目主页与插件索引

项目主页是一份单页的插件目录，插件索引则是一份机器可读的 JSON：

- 项目主页：<https://y2ggg.github.io/dsh-plugins/>
- 插件索引：<https://y2ggg.github.io/dsh-plugins/index.json>

在 DSH 的 **插件 → 实验性插件** 中开启 **自定义插件索引**，然后在 **发现 → 添加索引源** 中填入上面的索引地址，就可以浏览和安装这些插件。

主页由 [`scripts/build-plugin-site.mjs`](./scripts/build-plugin-site.mjs) 从 [`docs/index.json`](./docs/index.json) 生成。发布新版本后运行 `pnpm run build:index`，会一起更新索引、图标和主页；只改主页模板或样式后，也可以运行 `pnpm run build:site` 单独重建 `docs/index.html`。

这些插件当前面向 DSH 0.4.x，已在 0.4.0-rc.1 与 0.4.0-rc.2 上验证；其中 session-deleter 1.2.0 要求 DSH 0.4.0-rc.2 及以上。DSH 0.3.x 请安装各插件 README 里注明的旧版本。各插件的功能、限制和安装说明见上表中的链接。

## 开发

仓库是一个 pnpm workspace，五个插件包都是纯 JavaScript，无需构建步骤。

```sh
pnpm -r ls --depth -1
```

发布某个包的新版本时，更新该包的版本号并执行 `npm publish`，然后运行 `pnpm run build:index` 更新索引。

## 许可证

[MIT](./LICENSE)
