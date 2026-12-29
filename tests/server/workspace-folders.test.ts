import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createWorkspaceFolder,
  listWorkspaceFolders,
} from '../../packages/server/src/modules/studio/controllers/sessions'

const roots: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('workspace folder endpoints', () => {
  it('auto-creates an explicitly configured WORKSPACE_BASE directory when listing', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'ws-base-'))
    roots.push(parent)
    const customBase = join(parent, 'workspaces')
    vi.stubEnv('WORKSPACE_BASE', customBase)

    expect(existsSync(customBase)).toBe(false)

    const ctx: any = { query: {}, status: 200, body: null }
    await listWorkspaceFolders(ctx)

    expect(ctx.status).toBe(200)
    expect(existsSync(customBase)).toBe(true)
    expect(ctx.body).toEqual({
      base: customBase,
      current: '',
      folders: [],
    })
  })

  it('auto-creates WORKSPACE_BASE and returns created folder metadata', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'ws-create-'))
    roots.push(parent)
    const customBase = join(parent, 'workspaces')
    vi.stubEnv('WORKSPACE_BASE', customBase)

    const ctx: any = {
      request: { body: { parentPath: '', name: 'my-project' } },
      status: 200,
      body: null,
    }
    await createWorkspaceFolder(ctx)

    expect(ctx.status).toBe(200)
    expect(existsSync(join(customBase, 'my-project'))).toBe(true)
    expect(ctx.body).toEqual({
      ok: true,
      folder: {
        name: 'my-project',
        path: 'my-project',
        fullPath: join(customBase, 'my-project'),
      },
    })
  })
})
