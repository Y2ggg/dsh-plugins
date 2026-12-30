import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  attachmentHome,
  attachmentStoreRoot,
  dshHome,
  projectionCacheDir,
  requestImagesDir,
  sessionsRoot,
  storageRoot,
} from '../paths.js'

test('cleanup roots prefer the live services over configuration and defaults', () => {
  const sessions = resolve('/tmp/sd-live/sessions-root')
  const storage = resolve('/tmp/sd-live/storage-root')
  const home = resolve('/tmp/sd-live/dsh-home')
  const ctx = {
    sessionPersistence: { persistenceId: JSON.stringify(['jsonl', sessions]) },
    get(name) {
      if (name === 'storage.backend.json') return { root: storage }
      if (name === 'attachments') return { root: join(home, 'attachments', 'v1') }
      return undefined
    },
  }
  assert.equal(sessionsRoot(ctx), sessions)
  assert.equal(storageRoot(ctx), storage)
  assert.equal(projectionCacheDir(ctx), join(storage, 'session_projcache', 'sessions'))
  assert.equal(attachmentHome(ctx), home)
  assert.equal(attachmentStoreRoot(ctx), join(home, 'attachments', 'v1'))
  assert.equal(requestImagesDir(ctx), join(home, 'cache', 'attachments', 'request-images'))
})

test('configured roots resolve relative paths and tilde like DSH does', () => {
  const ctx = {
    get(name) {
      if (name !== 'configEditor') return undefined
      return {
        entries: () => [
          {
            options: {
              name: '@deepseek-ai/dsh-session-persistence-jsonl',
              config: { root: 'relative-sessions' },
            },
          },
          {
            options: {
              name: '@deepseek-ai/dsh-storage-json',
              config: { root: 'relative-storages' },
            },
          },
          {
            options: {
              name: '@deepseek-ai/dsh-attachment-local',
              config: { dshHome: '~/custom-dsh' },
            },
          },
        ],
      }
    },
  }
  assert.equal(sessionsRoot(ctx), resolve('relative-sessions'))
  assert.equal(storageRoot(ctx), resolve('relative-storages'))
  assert.equal(attachmentHome(ctx), resolve(join(homedir(), 'custom-dsh')))
})

test('the storage hub registry exposes the backend root when direct service lookup is unavailable', () => {
  const ctx = {
    get(name) {
      if (name !== 'storage') return undefined
      return {
        backend: {
          get: (backendName) => (backendName === 'json' ? { root: '/tmp/sd-hub-root' } : undefined),
        },
      }
    },
  }
  assert.equal(storageRoot(ctx), resolve('/tmp/sd-hub-root'))
})

test('defaults follow DSH_HOME with tilde expansion and whitespace fallback', () => {
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = '~/custom-home'
    assert.equal(dshHome(), resolve(join(homedir(), 'custom-home')))

    process.env.DSH_HOME = '   '
    assert.equal(dshHome(), resolve(join(homedir(), '.dsh')))

    process.env.DSH_HOME = '/tmp/sd-env-home'
    const ctx = { get: () => undefined }
    assert.equal(sessionsRoot(ctx), resolve('/tmp/sd-env-home/sessions'))
    assert.equal(storageRoot(ctx), resolve('/tmp/sd-env-home/storages'))
    assert.equal(attachmentHome(ctx), resolve('/tmp/sd-env-home'))
    assert.equal(attachmentStoreRoot(ctx), resolve('/tmp/sd-env-home/attachments/v1'))

    const otherBackend = {
      sessionPersistence: { persistenceId: JSON.stringify(['sqlite', '/tmp/sd-other.sqlite']) },
      get: () => undefined,
    }
    assert.equal(sessionsRoot(otherBackend), resolve('/tmp/sd-env-home/sessions'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})
