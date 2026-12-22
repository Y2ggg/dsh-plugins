#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const docsDir = path.join(root, 'docs')
const indexPath = path.join(docsDir, 'index.json')
const outputPath = path.join(docsDir, 'index.html')

const siteUrl = 'https://y2ggg.github.io/dsh-plugins/'
const repoUrl = 'https://github.com/Y2ggg/dsh-plugins'

const escapeHtml = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

const installCommand = (name) => `dsh plugin --profile <profile> add ${name}`

const renderPluginCard = (plugin, position) => {
  const title = plugin.title?.zh ?? plugin.name
  const version = plugin.versions?.at(-1)
  const directory = plugin.repository?.directory
  const readmeUrl = directory
    ? `${repoUrl}/blob/main/${directory}/README.md`
    : `${repoUrl}#readme`
  const sourceUrl = directory
    ? `${repoUrl}/tree/main/${directory}`
    : repoUrl
  const npmUrl = `https://www.npmjs.com/package/${plugin.name}`
  const command = installCommand(plugin.name)
  const engine = version?.engines?.dsh

  return [
    '        <article class="plugin-card">',
    `          <span class="plugin-index" aria-hidden="true">${String(position + 1).padStart(2, '0')}</span>`,
    '          <div class="plugin-head">',
    `            <img class="plugin-icon" src="${escapeHtml(plugin.icon)}" alt="" width="48" height="48">`,
    '            <div>',
    `              <h3><a href="${escapeHtml(readmeUrl)}">${escapeHtml(title)}</a></h3>`,
    `              <p class="plugin-name"><code>${escapeHtml(plugin.name)}</code></p>`,
    '            </div>',
    '          </div>',
    `          <p class="plugin-description">${escapeHtml(plugin.description?.zh ?? plugin.description?.en ?? '')}</p>`,
    '          <div class="plugin-footer">',
    '            <p class="plugin-meta">',
    `              <span>v${escapeHtml(version?.version ?? '-')}</span>`,
    engine ? `              <span>DSH ${escapeHtml(engine)}</span>` : '',
    '            </p>',
    '            <div class="plugin-install">',
    `              <code>${escapeHtml(command)}</code>`,
    `              <button class="copy-button" type="button" data-copy="${escapeHtml(command)}" aria-label="复制「${escapeHtml(title)}」的安装命令">复制</button>`,
    '            </div>',
    '            <p class="plugin-links">',
    `              <a href="${escapeHtml(readmeUrl)}">说明文档</a>`,
    `              <a href="${escapeHtml(sourceUrl)}">源码目录</a>`,
    `              <a href="${escapeHtml(npmUrl)}">npm</a>`,
    '            </p>',
    '          </div>',
    '        </article>',
  ]
    .filter(Boolean)
    .join('\n')
}

export function renderPluginSite(index) {
  const plugins = index.plugins ?? []
  const pluginCount = plugins.length
  const siteName = index.title?.zh ?? 'DeepSeek Harness 插件'
  const description = index.description?.zh ?? ''
  const indexUrl = `${siteUrl}index.json`
  const example = plugins[0]?.name ?? '@william-yang/dsh-attention-notify'
  const exampleCommand = installCommand(example)
  const cards = plugins.map(renderPluginCard).join('\n')

  return `<!doctype html>
<!-- 由 scripts/build-plugin-site.mjs 从 docs/index.json 生成，请勿手工编辑。 -->
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${escapeHtml(siteName)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <meta name="theme-color" content="#f4f6ef" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#131f1c" media="(prefers-color-scheme: dark)">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="${escapeHtml(siteName)}">
  <meta property="og:title" content="${escapeHtml(siteName)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:url" content="${siteUrl}">
  <link rel="canonical" href="${siteUrl}">
  <link rel="icon" href="favicon.svg" type="image/svg+xml">
  <link rel="alternate" type="application/json" href="index.json" title="DeepSeek Harness 插件索引">
  <link rel="stylesheet" href="styles.css">
</head>
<body>
  <a class="skip-link" href="#main">跳到主要内容</a>

  <header class="site-header">
    <div class="wrap header-inner">
      <a class="brand" href="./" aria-label="DeepSeek Harness 插件首页">
        <img src="favicon.svg" alt="" width="30" height="30">
        <span>DSH 插件</span>
      </a>
      <nav class="site-nav" aria-label="主导航">
        <a href="#plugins">插件</a>
        <a href="#install">安装</a>
        <a href="#index">插件索引</a>
        <a class="nav-github" href="${repoUrl}">GitHub</a>
      </nav>
    </div>
  </header>

  <main id="main">
    <section class="hero wrap" aria-labelledby="hero-title">
      <p class="eyebrow">DeepSeek Harness · plugin collection</p>
      <h1 id="hero-title">给 DeepSeek Harness<br><span class="highlight">加几个顺手的小插件。</span></h1>
      <p class="lead">${pluginCount} 个开源的 DeepSeek Harness 插件：任务提醒、会话删除、会话搜索、Token 费用与工作区状态。纯 JavaScript，无需构建；从 npm 安装，也可以在 DSH 的插件索引里发现。</p>
      <div class="actions">
        <a class="button primary" href="#plugins">浏览插件 <span aria-hidden="true">↓</span></a>
        <a class="button secondary" href="${repoUrl}">查看源码 <span aria-hidden="true">↗</span></a>
      </div>
      <ul class="assurances" aria-label="项目特点">
        <li>MIT 开源</li>
        <li>${pluginCount} 个插件</li>
        <li>无需构建</li>
        <li>DSH 0.3.x</li>
      </ul>
    </section>

    <section class="section wrap" id="plugins" aria-labelledby="plugins-title">
      <header class="section-head">
        <p class="eyebrow">Plugins</p>
        <h2 id="plugins-title">${pluginCount} 个插件，各解决一件小事</h2>
        <p class="section-lead">每个标题链接到对应的 README，那里有功能说明、限制和配置。当前在 DSH 0.3.0-rc.4 上验证。</p>
      </header>
      <div class="plugin-grid">
${cards}
      </div>
    </section>

    <section class="section wrap" id="install" aria-labelledby="install-title">
      <header class="section-head">
        <p class="eyebrow">Install</p>
        <h2 id="install-title">从 npm 安装一个插件</h2>
      </header>
      <div class="panel">
        <p>在装有 <code>dsh</code> CLI 的终端里运行下面的命令，把 <code>&lt;profile&gt;</code> 换成你的 profile 名。每张插件卡片上也都能复制各自的命令。</p>
        <div class="code-row">
          <code>${escapeHtml(exampleCommand)}</code>
          <button class="copy-button" type="button" data-copy="${escapeHtml(exampleCommand)}" aria-label="复制安装命令示例">复制</button>
        </div>
        <p class="fineprint">也可以让 DSH 中的 Agent 通过 <code>plugin_manager</code> 安装这个包。装完后按对应 README 的说明重启 DSH 或刷新页面。</p>
      </div>
    </section>

    <section class="section wrap" id="index" aria-labelledby="index-title">
      <header class="section-head">
        <p class="eyebrow">Plugin index</p>
        <h2 id="index-title">在 DSH 里发现并安装</h2>
      </header>
      <div class="panel">
        <ol class="index-steps">
          <li>在 DSH 的 <strong>插件 → 实验性插件</strong> 中开启 <strong>自定义插件索引</strong>。</li>
          <li>在 <strong>发现 → 添加索引源</strong> 中填入下面的地址。</li>
        </ol>
        <div class="code-row">
          <code>${escapeHtml(indexUrl)}</code>
          <button class="copy-button" type="button" data-copy="${escapeHtml(indexUrl)}" aria-label="复制插件索引地址">复制</button>
        </div>
        <p class="fineprint">索引是机器可读的 JSON，页面上的插件卡片也由它生成；<a href="index.json">直接查看 index.json</a>。</p>
      </div>
    </section>
  </main>

  <footer class="site-footer">
    <div class="wrap footer-inner">
      <p>由 <a href="https://github.com/Y2ggg">william-yang</a> 维护 · <a href="${repoUrl}/blob/main/LICENSE">MIT 许可证</a></p>
      <nav class="footer-nav" aria-label="页脚导航">
        <a href="${repoUrl}">GitHub</a>
        <a href="index.json">index.json</a>
      </nav>
    </div>
  </footer>

  <p id="copy-status" class="sr-only" role="status" aria-live="polite"></p>

  <script>
    (() => {
      const status = document.getElementById('copy-status')
      const labels = new WeakMap()
      const timers = new WeakMap()

      const writeClipboard = async (text) => {
        if (navigator.clipboard && window.isSecureContext) {
          try {
            await navigator.clipboard.writeText(text)
            return true
          } catch (error) {
            // Fall through to the selection-based fallback.
          }
        }
        const area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.top = '0'
        area.style.opacity = '0'
        document.body.append(area)
        area.select()
        let copied = false
        try {
          copied = document.execCommand('copy')
        } catch (error) {
          copied = false
        }
        area.remove()
        return copied
      }

      for (const button of document.querySelectorAll('button[data-copy]')) {
        labels.set(button, button.textContent)
        button.addEventListener('click', async () => {
          const copied = await writeClipboard(button.dataset.copy)
          button.textContent = copied ? '已复制' : '复制失败'
          button.dataset.state = copied ? 'copied' : 'failed'
          if (status) {
            status.textContent = copied ? '已复制到剪贴板' : '复制失败，请手动选择文本复制'
          }
          window.clearTimeout(timers.get(button))
          timers.set(
            button,
            window.setTimeout(() => {
              button.textContent = labels.get(button)
              delete button.dataset.state
            }, 1800),
          )
        })
      }
    })()
  </script>
</body>
</html>
`
}

async function main() {
  const index = JSON.parse(await readFile(indexPath, 'utf8'))
  await writeFile(outputPath, renderPluginSite(index))
  console.log(`Wrote docs/index.html with ${index.plugins?.length ?? 0} plugins`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
