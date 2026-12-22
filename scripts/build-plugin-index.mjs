#!/usr/bin/env node
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderPluginSite } from './build-plugin-site.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const docsDir = path.join(root, 'docs')
const iconsDir = path.join(docsDir, 'icons')
const repoUrl = 'https://github.com/Y2ggg/dsh-plugins'
const registry = 'https://registry.npmjs.org'
const packageDirs = [
  'attention-notify',
  'session-deleter',
  'session-search',
  'token-cost',
  'workspace-status',
]

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'))

await mkdir(iconsDir, { recursive: true })

const plugins = []
for (const dir of packageDirs) {
  const pkg = await readJson(path.join(root, dir, 'package.json'))
  const localeEn = await readJson(path.join(root, dir, 'locale', 'en.json'))
  const localeZh = await readJson(path.join(root, dir, 'locale', 'zh.json'))

  const response = await fetch(`${registry}/${encodeURIComponent(pkg.name)}`)
  if (!response.ok) {
    throw new Error(`${pkg.name}: registry returned ${response.status}`)
  }
  const registryData = await response.json()
  const publishedAt = registryData.time?.[pkg.version]
  if (!publishedAt) {
    throw new Error(`${pkg.name}@${pkg.version} 还没有发布到 npm`)
  }

  await copyFile(
    path.join(root, dir, 'icon.svg'),
    path.join(iconsDir, `${dir}.svg`),
  )

  plugins.push({
    name: pkg.name,
    title: {
      en: localeEn.meta.title,
      zh: localeZh.meta.title,
    },
    description: {
      en: localeEn.meta.description,
      zh: localeZh.meta.description,
    },
    icon: `icons/${dir}.svg`,
    author: 'william-yang',
    homepage: `${repoUrl}#readme`,
    repository: {
      url: repoUrl,
      directory: dir,
    },
    versions: [
      {
        version: pkg.version,
        publishTimestamp: Math.floor(Date.parse(publishedAt) / 1000),
        source: { type: 'npm' },
        engines: { dsh: pkg.engines.dsh },
      },
    ],
  })
}

const index = {
  format: 1,
  title: {
    en: 'DeepSeek Harness plugins by william-yang',
    zh: 'william-yang 的 DeepSeek Harness 插件',
  },
  description: {
    en: 'Plugins for DeepSeek Harness: task notifications, session tools, token cost, and workspace status.',
    zh: 'DeepSeek Harness 插件：任务提醒、会话工具、token 费用与工作区状态。',
  },
  plugins,
}

await writeFile(path.join(docsDir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`)
await writeFile(path.join(docsDir, '.nojekyll'), '')
await writeFile(path.join(docsDir, 'index.html'), renderPluginSite(index))
console.log(`Wrote docs/index.json and docs/index.html with ${plugins.length} plugins`)
