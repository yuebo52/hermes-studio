import { execFileSync } from 'child_process'
import { describe, expect, it } from 'vitest'

describe('agent bridge MCP runtime imports', () => {
  it.each(['split', 'legacy'])('supports %s runtime management, cleanup and discovery', (layout) => {
    const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', String.raw`
import contextlib
import importlib.util
import json
import sys
import threading
import types
from pathlib import Path

path = Path("packages/server/src/modules/hermes/services/bridge/python/hermes_bridge.py")
spec = importlib.util.spec_from_file_location("hermes_bridge", path)
bridge = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = bridge
spec.loader.exec_module(bridge)

# No installed Hermes runtime or live MCP servers are needed.
for name in list(sys.modules):
    if name == "tools" or name.startswith("tools."):
        del sys.modules[name]
tools = types.ModuleType("tools")
tools.__path__ = []
sys.modules["tools"] = tools
core = types.ModuleType("tools.mcp_tool")
core._servers = {}
core._lock = threading.RLock()
sys.modules[core.__name__] = core
calls = []
def discover():
    calls.append("discover")
    return ["mcp_probe_read"]
def register():
    calls.append("register")
def run_on_loop(fn, timeout):
    calls.append("loop")
    return fn()

if sys.argv[1] == "split":
    loop = types.ModuleType("tools.mcp_tool_loop")
    loop._run_on_mcp_loop = run_on_loop
    sys.modules[loop.__name__] = loop
    discovery = types.ModuleType("tools.mcp_tool_discovery")
    discovery.discover_mcp_tools = discover
    discovery.register_mcp_servers = register
    sys.modules[discovery.__name__] = discovery
    # Access to deprecated aliases must never be attempted on split runtimes.
    def reject_alias(name):
        if name in ("discover_mcp_tools", "register_mcp_servers", "_run_on_mcp_loop"):
            raise AssertionError("deprecated core alias: " + name)
        raise AttributeError(name)
    core.__getattr__ = reject_alias
else:
    sys.modules["tools.mcp_tool_loop"] = None
    sys.modules["tools.mcp_tool_discovery"] = None
    core._run_on_mcp_loop = run_on_loop
    core.discover_mcp_tools = discover
    core.register_mcp_servers = register

server = bridge.BridgeServer("tcp://127.0.0.1:0")
server._read_mcp_config = lambda profile: {"mcp_servers": {}}
listed = server._handle_mcp_action("mcp_list", {}, "default")
# Verify that reload dispatch receives the resolved functions and shared state.
def reload(req, profile, servers, lock, run, discover_fn, register_fn):
    assert servers is core._servers and lock is core._lock
    assert run is run_on_loop
    register_fn()
    return {"ok": True, "tools": discover_fn()}
server._mcp_reload = reload
reloaded = server._handle_mcp_action("mcp_reload", {}, "default")
class Task:
    def shutdown(self):
        calls.append("shutdown")
core._servers["probe"] = Task()
stopped = server._shutdown_all_mcp_servers()
import bridge_runtime
bridge_runtime._ensure_agent_imports = lambda: None
discovered = bridge_runtime._discover_bridge_mcp_tools()
print(json.dumps({"listed": listed["ok"], "reloaded": reloaded,
                  "stopped": stopped, "remaining": len(core._servers),
                  "discovered": discovered, "calls": calls}))
`, layout], { cwd: process.cwd(), encoding: 'utf-8', stdio: 'pipe' })
    expect(JSON.parse(output)).toEqual({
      listed: true,
      reloaded: { ok: true, tools: ['mcp_probe_read'] },
      stopped: 1,
      remaining: 0,
      discovered: ['mcp_probe_read'],
      calls: ['register', 'discover', 'loop', 'shutdown', 'discover'],
    })
  })

  it('skips blocking MCP discovery during _log_worker_startup_context by default', () => {
    const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', String.raw`
import contextlib
import importlib.util
import json
import os
import sys
from pathlib import Path

os.environ.pop("HERMES_BRIDGE_STARTUP_DISCOVERY", None)
path = Path("packages/server/src/modules/hermes/services/bridge/python/hermes_bridge.py")
spec = importlib.util.spec_from_file_location("hermes_bridge", path)
bridge = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = bridge
spec.loader.exec_module(bridge)

import bridge_runtime
calls = []
bridge_runtime._load_cfg = lambda: {"mcp_servers": {"ekko-studio-api": {"enabled": True}}}
bridge_runtime._resolve_model = lambda cfg: "test-model"
bridge_runtime._discover_bridge_mcp_tools = lambda: calls.append("discover") or []
bridge_runtime._load_enabled_toolsets = lambda: calls.append("toolsets") or []
bridge_runtime._log_worker_startup_context("default")
print(json.dumps({"calls": calls}))
`], { cwd: process.cwd(), encoding: 'utf-8', stdio: 'pipe' })
    expect(JSON.parse(output)).toEqual({ calls: [] })
  })

  it('reads and saves MCP config and runtime config without PyYAML', () => {
    const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', String.raw`
import contextlib
import importlib.util
import json
import os
import sys
import tempfile
import types
from pathlib import Path

# Simulate Hermes 0.21.6+ container where PyYAML is absent
sys.modules["yaml"] = None

path = Path("packages/server/src/modules/hermes/services/bridge/python/hermes_bridge.py")
spec = importlib.util.spec_from_file_location("hermes_bridge", path)
bridge = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = bridge
spec.loader.exec_module(bridge)

import bridge_runtime

with tempfile.TemporaryDirectory() as tmp:
    home = Path(tmp)
    (home / "config.yaml").write_text("mcp_servers:\n  demo:\n    enabled: true\nterminal:\n  backend: local\n", encoding="utf-8")

    # 1) hermes_yaml path
    hermes_yaml = types.ModuleType("hermes_yaml")
    hermes_yaml.safe_load = lambda src: json.loads(json.dumps({
        "mcp_servers": {"demo": {"enabled": True}},
        "terminal": {"backend": "local"},
    }))
    sys.modules["hermes_yaml"] = hermes_yaml

    utils_mod = types.ModuleType("utils")
    saved = {}
    def fake_atomic_yaml_write(p, data, sort_keys=False):
        saved["path"] = str(p)
        saved["data"] = data
    utils_mod.atomic_yaml_write = fake_atomic_yaml_write
    sys.modules["utils"] = utils_mod

    server = bridge.BridgeServer("tcp://127.0.0.1:0")
    bridge_runtime._hermes_home = lambda: home
    bridge_runtime._profile_home = lambda _p=None: home

    import bridge_server as bs
    bs._profile_home = lambda _p=None: home

    mcp_cfg = server._read_mcp_config("default")
    server._save_mcp_config({"mcp_servers": {"demo": {"enabled": False}}}, "default")

    bridge_runtime._ensure_agent_imports = lambda: None
    sys.modules["hermes_cli"] = None
    sys.modules["hermes_cli.config"] = None
    fallback_cfg = bridge_runtime._load_cfg("default")

    os.environ["HERMES_HOME"] = str(home)
    os.environ.pop("TERMINAL_ENV", None)
    bridge_runtime._refresh_terminal_env()
    term_env = os.environ.get("TERMINAL_ENV")

    # 2) ruamel.yaml fallback path when both hermes_yaml and yaml are absent
    sys.modules["hermes_yaml"] = None
    ruamel = types.ModuleType("ruamel")
    ruamel_yaml = types.ModuleType("ruamel.yaml")
    class FakeYAML:
        def __init__(self, typ=None):
            self.typ = typ
        def load(self, src):
            return {"mcp_servers": {"ruamel_ok": {"enabled": True}}}
    ruamel_yaml.YAML = FakeYAML
    ruamel.yaml = ruamel_yaml
    sys.modules["ruamel"] = ruamel
    sys.modules["ruamel.yaml"] = ruamel_yaml

    ruamel_cfg = server._read_mcp_config("default")

    print(json.dumps({
        "mcp_cfg": mcp_cfg,
        "saved": saved,
        "fallback_cfg": fallback_cfg,
        "term_env": term_env,
        "ruamel_cfg": ruamel_cfg,
    }))
`], { cwd: process.cwd(), encoding: 'utf-8', stdio: 'pipe' })
    expect(JSON.parse(output)).toEqual({
      mcp_cfg: { mcp_servers: { demo: { enabled: true } }, terminal: { backend: 'local' } },
      saved: {
        path: expect.stringContaining('config.yaml'),
        data: { mcp_servers: { demo: { enabled: false } } },
      },
      fallback_cfg: { mcp_servers: { demo: { enabled: true } }, terminal: { backend: 'local' } },
      term_env: 'local',
      ruamel_cfg: { mcp_servers: { ruamel_ok: { enabled: true } } },
    })
  })

  it('connects a configured MCP server on demand when testing it', () => {
    const output = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', String.raw`
import contextlib
import importlib.util
import json
import sys
import threading
import types
from pathlib import Path

path = Path("packages/server/src/modules/hermes/services/bridge/python/hermes_bridge.py")
spec = importlib.util.spec_from_file_location("hermes_bridge", path)
bridge = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = bridge
spec.loader.exec_module(bridge)

for name in list(sys.modules):
    if name == "tools" or name.startswith("tools."):
        del sys.modules[name]
tools = types.ModuleType("tools")
tools.__path__ = []
sys.modules["tools"] = tools
core = types.ModuleType("tools.mcp_tool")
core._servers = {}
core._lock = threading.RLock()
sys.modules[core.__name__] = core
loop = types.ModuleType("tools.mcp_tool_loop")
loop._run_on_mcp_loop = lambda fn, timeout: fn()
sys.modules[loop.__name__] = loop
discovery = types.ModuleType("tools.mcp_tool_discovery")
discovery.discover_mcp_tools = lambda: []
def register(cfgs):
    for sname in cfgs:
        task = types.SimpleNamespace(_tools=[types.SimpleNamespace(name="studio_ping")], _error=None)
        core._servers[sname] = task
discovery.register_mcp_servers = register
sys.modules[discovery.__name__] = discovery

import bridge_server as bs
bs._profile_env = lambda _p=None: contextlib.nullcontext()

server = bridge.BridgeServer("tcp://127.0.0.1:0")
server._read_mcp_config = lambda profile: {"mcp_servers": {"hermes-studio-api": {"command": "studio"}}}

res = server._handle_mcp_action("mcp_server_test", {"name": "hermes-studio-api"}, "default")
print(json.dumps(res))
`], { cwd: process.cwd(), encoding: 'utf-8', stdio: 'pipe' })
    expect(JSON.parse(output)).toEqual({ ok: true, tools: ['studio_ping'] })
  })
})
