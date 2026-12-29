import { execFileSync } from 'child_process'
import { mkdtempSync, mkdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'

const tempDirs: string[] = []

function makeTempHermesHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-delete-fastpath-'))
  tempDirs.push(dir)
  return dir
}

describe('session delete fast path', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    delete process.env.HERMES_HOME
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('checks single and batch session existence without reading messages', async () => {
    const home = makeTempHermesHome()
    process.env.HERMES_HOME = home
    const dbPath = join(home, 'state.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL
      );
      INSERT INTO sessions (id, source) VALUES
        ('s1', 'cli'),
        ('s2', 'desktop'),
        ('tool-1', 'tool'),
        ('compress_1', 'cli');
    `)
    db.close()

    const {
      hasExactSessionInDbWithProfile,
      findExistingSessionIdsInDbWithProfile,
    } = await import('../../packages/server/src/modules/hermes/services/history/sessions-db')

    expect(await hasExactSessionInDbWithProfile('s1', 'default')).toBe(true)
    expect(await hasExactSessionInDbWithProfile('missing', 'default')).toBe(false)
    expect(await hasExactSessionInDbWithProfile('tool-1', 'default')).toBe(false)
    expect(await hasExactSessionInDbWithProfile('compress_1', 'default')).toBe(false)

    const found = await findExistingSessionIdsInDbWithProfile(
      ['s1', 's1', 's2', 'missing', 'tool-1', 'compress_1', ''],
      'default',
    )
    expect(Array.from(found).sort()).toEqual(['s1', 's2'])

    const missingProfileDir = join(home, 'profiles', 'empty-profile')
    mkdirSync(missingProfileDir, { recursive: true })
    expect(await hasExactSessionInDbWithProfile('s1', 'empty-profile')).toBe(false)
    expect(Array.from(await findExistingSessionIdsInDbWithProfile(['s1'], 'empty-profile'))).toEqual([])
  })

  it('supports persistence_assembly delete_session and delete_sessions in BridgeServer', () => {
    const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', String.raw`
import contextlib
import importlib.util
import json
import sys
import tempfile
import types
from pathlib import Path

bridge_dir = Path("packages/server/src/modules/hermes/services/bridge/python").resolve()
sys.path.insert(0, str(bridge_dir))

tmp_home = Path(tempfile.mkdtemp(prefix="hermes-bridge-del-"))
(tmp_home / "state.db").touch()

events = []

class FakeSessions:
    def resolve_id(self, sid):
        if sid == "missing":
            return None
        return sid
    def delete(self, sid, refuse_guarded=False, media_root=None):
        events.append(("delete", sid, refuse_guarded, media_root))
        if sid == "guarded":
            raise RuntimeError("SessionWriteGuarded: active lease")
        return [sid]

class FakePersistence:
    def __init__(self, home):
        self.scope = types.SimpleNamespace(profile_dir=home)
        self.sessions = FakeSessions()

pa = types.ModuleType("persistence_assembly")
@contextlib.contextmanager
def open_persistence(scope, eager=False):
    events.append(("open", str(scope), eager))
    try:
        yield FakePersistence(scope)
    finally:
        events.append(("close", str(scope)))
pa.open_persistence = open_persistence
pa.profile_scope = lambda home: home
sys.modules["persistence_assembly"] = pa

sr = types.ModuleType("session_retention")
sr.after_sessions_removed = lambda store, profile_dir, removed, reason, primary, sessions_dir: events.append(("after", primary, reason))
sys.modules["session_retention"] = sr

gw = types.ModuleType("gateway")
gw.__path__ = []
gw_media = types.ModuleType("gateway.session_ingress_media")
gw_media.native_inputs_root = lambda: tmp_home / "media"
sys.modules["gateway"] = gw
sys.modules["gateway.session_ingress_media"] = gw_media

spec = importlib.util.spec_from_file_location("bridge_server_test", bridge_dir / "bridge_server.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

mod._ensure_agent_imports = lambda: None
mod._profile_home = lambda profile: tmp_home
mod._apply_profile_env = lambda profile: (events.append(("apply_env", profile)), "orig")[1]
mod._restore_profile_env = lambda orig: events.append(("restore_env", orig))

server = object.__new__(mod.BridgeServer)
class FakePool:
    def destroy(self, sid):
        events.append(("pool_destroy", sid))
server.pool = FakePool()

single_ok = server._delete_session("s1", "default")
single_missing = server._delete_session("missing", "default")
single_guarded = server._delete_session("guarded", "default")
batch = server._delete_sessions(["s2", "missing", "guarded"], "default")

print(json.dumps({
    "single_ok": single_ok,
    "single_missing": single_missing,
    "single_guarded": single_guarded,
    "batch": batch,
    "open_count": sum(1 for e in events if e[0] == "open"),
    "close_count": sum(1 for e in events if e[0] == "close"),
    "restore_count": sum(1 for e in events if e[0] == "restore_env"),
}))
`], { encoding: 'utf-8' })

    const parsed = JSON.parse(output.trim())
    expect(parsed.single_ok).toEqual({ deleted: true, session_id: 's1' })
    expect(parsed.single_missing).toEqual({ deleted: false, not_found: true, session_id: 'missing' })
    expect(parsed.single_guarded).toEqual({
      deleted: false,
      session_id: 'guarded',
      error: 'SessionWriteGuarded: active lease',
    })
    expect(parsed.batch).toEqual({
      deleted: ['s2'],
      not_found: ['missing'],
      failed: [{ id: 'guarded', error: 'SessionWriteGuarded: active lease' }],
    })
    expect(parsed.open_count).toBe(4)
    expect(parsed.close_count).toBe(4)
    expect(parsed.restore_count).toBe(4)
  })

  it('falls back to hermes_state.SessionDB when persistence_assembly is unavailable', () => {
    const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', String.raw`
import importlib.util
import json
import sys
import tempfile
import types
from pathlib import Path

bridge_dir = Path("packages/server/src/modules/hermes/services/bridge/python").resolve()
sys.path.insert(0, str(bridge_dir))

tmp_home = Path(tempfile.mkdtemp(prefix="hermes-bridge-legacy-"))
(tmp_home / "state.db").touch()

# Force ImportError for persistence_assembly
sys.modules["persistence_assembly"] = None

closed = []
class FakeSessionDB:
    def __init__(self, db_path):
        self.db_path = db_path
    def delete_session(self, sid):
        if sid == "exists":
            return True
        if sid == "boom":
            raise RuntimeError("locked")
        return False
    def close(self):
        closed.append(str(self.db_path))

hs = types.ModuleType("hermes_state")
hs.SessionDB = FakeSessionDB
sys.modules["hermes_state"] = hs

spec = importlib.util.spec_from_file_location("bridge_server_legacy", bridge_dir / "bridge_server.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

mod._ensure_agent_imports = lambda: None
mod._profile_home = lambda profile: tmp_home
mod._apply_profile_env = lambda profile: "orig"
mod._restore_profile_env = lambda orig: None

server = object.__new__(mod.BridgeServer)
class FakePool:
    def destroy(self, sid):
        pass
server.pool = FakePool()

res = server._delete_sessions(["exists", "missing", "boom"], "default")
print(json.dumps({"res": res, "closed": len(closed)}))
`], { encoding: 'utf-8' })

    const parsed = JSON.parse(output.trim())
    expect(parsed.res).toEqual({
      deleted: ['exists'],
      not_found: ['missing'],
      failed: [{ id: 'boom', error: 'locked' }],
    })
    expect(parsed.closed).toBe(1)
  })
})
