import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const execHermesWithBinMock = vi.hoisted(() => vi.fn())

vi.mock('../../packages/server/src/modules/hermes/services/runtime/process', () => ({
  execHermesWithBin: execHermesWithBinMock,
  spawnHermesWithBin: vi.fn(),
}))

import {
  parseGatewayStatusesFromProfileList,
  parseProfileListRuntimeInfo,
} from '../../packages/server/src/modules/hermes/services/profiles/profile-list-parser'
import {
  invalidateProfileListRuntimeCache,
  listProfiles,
} from '../../packages/server/src/modules/hermes/services/runtime/cli'

describe('profile-list-parser (Hermes v1.1.2 5-column output)', () => {
  it('parses active profile with model and running gateway', () => {
    const stdout = [
      ' Profile          Model                        Gateway      Alias        Distribution',
      ' ───────────────    ───────────────────────────    ───────────    ───────────    ────────────────────',
      ' ◆default         group/free                   running      —            —',
      '',
    ].join('\n')

    const parsed = parseProfileListRuntimeInfo(stdout, ['default'])
    expect(parsed.get('default')).toEqual({
      active: true,
      gatewayStatus: 'running',
      alias: undefined,
    })
  })

  it('does not misread placeholder model column as gateway status', () => {
    const stdout = [
      ' Profile          Model                        Gateway      Alias        Distribution',
      ' ───────────────    ───────────────────────────    ───────────    ───────────    ────────────────────',
      ' ◆default         —                            running      —            —',
      '  worker          —                            stopped      wrk          —',
      '  idle            —                            —            idl          —',
      '',
    ].join('\n')

    const parsed = parseProfileListRuntimeInfo(stdout, ['default', 'worker', 'idle'])
    expect(parsed.get('default')).toEqual({
      active: true,
      gatewayStatus: 'running',
      alias: undefined,
    })
    expect(parsed.get('worker')).toEqual({
      active: false,
      gatewayStatus: 'stopped',
      alias: 'wrk',
    })
    expect(parsed.get('idle')).toEqual({
      active: false,
      gatewayStatus: '—',
      alias: 'idl',
    })
    expect(parseGatewayStatusesFromProfileList(stdout, ['default', 'worker']).get('default')).toBe('running')
  })
})

describe('hermesCli.listProfiles non-blocking runtime cache', () => {
  const originalHermesHome = process.env.HERMES_HOME
  let tempHome = ''

  beforeEach(async () => {
    vi.clearAllMocks()
    invalidateProfileListRuntimeCache()
    tempHome = await mkdtemp(join(tmpdir(), 'hermes-list-profiles-cache-'))
    process.env.HERMES_HOME = tempHome
    await writeFile(join(tempHome, 'active_profile'), 'default\n', 'utf-8')
    await writeFile(join(tempHome, 'config.yaml'), 'model:\n  default: group/free\n', 'utf-8')
  })

  afterEach(async () => {
    invalidateProfileListRuntimeCache()
    if (originalHermesHome === undefined) delete process.env.HERMES_HOME
    else process.env.HERMES_HOME = originalHermesHome
    await rm(tempHome, { recursive: true, force: true })
  })

  it('returns immediately without awaiting the CLI subprocess and reuses cached runtime info', async () => {
    let resolveCli!: (value: { stdout: string; stderr: string }) => void
    execHermesWithBinMock.mockImplementation(() => new Promise((resolve) => {
      resolveCli = resolve
    }))

    // Cold default call returns immediately from disk while triggering background refresh.
    const cold = await listProfiles()
    expect(cold).toEqual([
      {
        name: 'default',
        active: true,
        model: 'group/free',
        gatewayStatus: undefined,
        alias: '',
      },
    ])
    expect(execHermesWithBinMock).toHaveBeenCalledTimes(1)

    // Complete background refresh.
    resolveCli({
      stdout: ' Profile Model Gateway Alias Distribution\n ◆default — running — —\n',
      stderr: '',
    })
    await Promise.resolve()
    await Promise.resolve()
    await new Promise(resolve => setImmediate(resolve))

    // Subsequent default calls reuse cached gatewayStatus without spawning CLI again.
    const warm = await listProfiles()
    expect(warm).toEqual([
      {
        name: 'default',
        active: true,
        model: 'group/free',
        gatewayStatus: 'running',
        alias: '',
      },
    ])
    expect(execHermesWithBinMock).toHaveBeenCalledTimes(1)

    // Explicit fresh call awaits the CLI subprocess.
    execHermesWithBinMock.mockResolvedValueOnce({
      stdout: ' Profile Model Gateway Alias Distribution\n ◆default group/free stopped — —\n',
      stderr: '',
    })
    const fresh = await listProfiles({ fresh: true })
    expect(fresh[0].gatewayStatus).toBe('stopped')
    expect(execHermesWithBinMock).toHaveBeenCalledTimes(2)
  })
})
