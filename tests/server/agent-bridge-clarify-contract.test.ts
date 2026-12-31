import { execFileSync } from 'child_process'
import { describe, expect, it } from 'vitest'

const bridgeRuntimeStub = String.raw`
import contextlib
import importlib.util
import json
import sys
import tempfile
import types
from pathlib import Path

bridge_runtime = types.ModuleType("bridge_runtime")
bridge_runtime.APPROVAL_TIMEOUT_MS = 1000
bridge_runtime.APPROVAL_TIMEOUT_SECONDS = 1
bridge_runtime._agent_root = lambda: Path(tempfile.gettempdir())
bridge_runtime._apply_profile_env = lambda *_args, **_kwargs: None
bridge_runtime._approval_pattern_keys = lambda *_args, **_kwargs: []
bridge_runtime._base_hermes_home = lambda: Path(tempfile.gettempdir())
bridge_runtime._bridge_platform = lambda: "agent-bridge"
bridge_runtime._cfg_max_turns = lambda *_args, **_kwargs: 20
bridge_runtime._discover_bridge_mcp_tools = lambda *_args, **_kwargs: []
bridge_runtime._ensure_agent_imports = lambda: None
bridge_runtime._hermes_home = lambda *_args, **_kwargs: Path(tempfile.gettempdir())
bridge_runtime._install_execute_code_approval_memory_patch = lambda *_args, **_kwargs: None
bridge_runtime._install_stop_signal_handlers = lambda *_args, **_kwargs: None
bridge_runtime._jsonable = lambda value: value
bridge_runtime._load_cfg = lambda *_args, **_kwargs: {}
bridge_runtime._load_enabled_toolsets = lambda *_args, **_kwargs: []
bridge_runtime._load_fallback_model = lambda *_args, **_kwargs: None
bridge_runtime._load_reasoning_config = lambda *_args, **_kwargs: {}
bridge_runtime._load_service_tier = lambda *_args, **_kwargs: None
bridge_runtime._mcp_tool_names_from_names = lambda *_args, **_kwargs: []
bridge_runtime._persist_execute_code_approval_choice = lambda *_args, **_kwargs: None
bridge_runtime._positive_int = lambda value, default: int(value) if value else default
bridge_runtime._profile_home = lambda *_args, **_kwargs: Path(tempfile.gettempdir())
bridge_runtime._refresh_approval_allowlist = lambda *_args, **_kwargs: None
bridge_runtime._refresh_worker_profile_env = lambda *_args, **_kwargs: None
bridge_runtime._resolve_model = lambda *_args, **_kwargs: ("model", "provider")
bridge_runtime._resolve_runtime = lambda *_args, **_kwargs: {}
bridge_runtime._restore_profile_env = lambda *_args, **_kwargs: None
bridge_runtime._safe_load_yaml = lambda *_args, **_kwargs: {}
bridge_runtime._start_parent_process_watchdog = lambda *_args, **_kwargs: None
bridge_runtime._suppress_bridge_platform_hint = contextlib.nullcontext
bridge_runtime._title_user_message = lambda value: value
bridge_runtime._tool_names_from_definitions = lambda *_args, **_kwargs: []
bridge_runtime._worker_profile = lambda: "default"

@contextlib.contextmanager
def _profile_env(_profile):
    yield

bridge_runtime._profile_env = _profile_env
sys.modules["bridge_runtime"] = bridge_runtime

def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module
`

function runPython(script: string): any {
  try {
    return JSON.parse(execFileSync('python3', ['-c', script], {
      cwd: process.cwd(),
      encoding: 'utf-8',
      stdio: 'pipe',
    }))
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string }
    throw new Error([
      err.message || 'Python bridge clarify contract script failed',
      err.stdout ? `stdout:\n${err.stdout}` : '',
      err.stderr ? `stderr:\n${err.stderr}` : '',
    ].filter(Boolean).join('\n\n'))
  }
}

describe('Hermes bridge clarify contract', () => {
  it('supports the batch callback shape while preserving legacy single-question callbacks', () => {
    const result = runPython(`${bridgeRuntimeStub}
import json
import threading
import time

pool_module = load_module(
    "bridge_pool",
    "packages/server/src/modules/hermes/services/bridge/python/bridge_pool.py",
)
pool = pool_module.AgentPool()
pool._sessions["session-1"] = pool_module.AgentSession(
    "session-1", agent=None, current_run_id="run-1",
)
pool._runs["run-1"] = pool_module.RunRecord("run-1", "session-1")
run = pool._runs["run-1"]

def wait_for_clarify_id(timeout=5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        with pool._lock:
            ids = list(pool._clarify_requests)
        if ids:
            return ids[0]
        time.sleep(0.005)
    raise RuntimeError("clarify request did not appear")

def respond_later(clarify_id, answers, outcome):
    pool.respond_clarify(clarify_id, answers=answers, outcome=outcome)

def run_with_reply(callback, answers, outcome):
    clarify_id = [None]
    def responder():
        clarify_id[0] = wait_for_clarify_id()
        respond_later(clarify_id[0], answers, outcome)
    thread = threading.Thread(target=responder, daemon=True)
    thread.start()
    reply = callback()
    thread.join(5)
    return clarify_id[0], reply

questions = [
    {
        "qid": "q0",
        "question": "Gender?",
        "choices": ["Male (Recommended)", "Female"],
        "choices_offered": ["Male", "Female"],
        "multi_select": False,
    },
    {
        "qid": "q1",
        "question": "Birthday?",
        "choices": None,
        "choices_offered": None,
        "multi_select": False,
    },
]
batch_answers = {"q0": "Male (Recommended)", "q1": "1990-05-01"}
clarify_id, batch_reply = run_with_reply(
    lambda: pool._clarify_callback("session-1")(questions),
    batch_answers,
    "submitted",
)
batch_event = run.events[-1]

_, legacy_reply = run_with_reply(
    lambda: pool._clarify_callback("session-1")("Pick one?", ["Red", "Blue"], True),
    {"q0": "Blue"},
    "submitted",
)
_, legacy_cancel_reply = run_with_reply(
    lambda: pool._clarify_callback("session-1")("Pick one?", ["Red", "Blue"]),
    {"q0": "Blue"},
    "cancelled",
)

interrupt_result = {}
def blocking_callback():
    interrupt_result["reply"] = pool._clarify_callback("session-1")([{"question": "Wait?"}])
worker = threading.Thread(target=blocking_callback, daemon=True)
worker.start()
wait_for_clarify_id()
cancelled_count = pool._cancel_pending_clarifications("session-1", "Interrupted by user")
worker.join(5)

pool.CLARIFY_TIMEOUT_SECONDS = 0.05
timed_out_reply = pool._clarify_callback("session-1")([{"question": "Too late?"}])
missing_reply = pool.respond_clarify("missing", answers={"q0": "A"}, outcome="submitted")

print(json.dumps({
    "clarify_id": clarify_id,
    "batch_reply": batch_reply,
    "batch_event": batch_event,
    "legacy_reply": legacy_reply,
    "legacy_cancel_reply": legacy_cancel_reply,
    "cancelled_count": cancelled_count,
    "interrupt_reply": interrupt_result.get("reply"),
    "timed_out_reply": timed_out_reply,
    "missing_reply": missing_reply,
}, ensure_ascii=False))
`)

    expect(result.batch_reply).toEqual({
      answers: { q0: 'Male (Recommended)', q1: '1990-05-01' },
      outcome: 'submitted',
    })
    expect(result.batch_event).toMatchObject({
      event: 'clarify.requested',
      clarify_id: result.clarify_id,
      timeout_ms: 300_000,
      questions: [
        {
          qid: 'q0',
          question: 'Gender?',
          choices: ['Male (Recommended)', 'Female'],
          choices_offered: ['Male', 'Female'],
          multi_select: false,
        },
        {
          qid: 'q1',
          question: 'Birthday?',
          choices: null,
          choices_offered: null,
          multi_select: false,
        },
      ],
    })
    expect(result.legacy_reply).toBe('Blue')
    expect(result.legacy_cancel_reply).toBe('')
    expect(result.cancelled_count).toBe(1)
    expect(result.interrupt_reply).toEqual({
      answers: {},
      outcome: 'cancelled',
      notice: 'Interrupted by user',
    })
    expect(result.timed_out_reply).toMatchObject({ answers: {}, outcome: 'timed_out' })
    expect(result.missing_reply).toEqual({ clarify_id: 'missing', resolved: false })
  })

  it('parses structured clarify_respond requests in the bridge server', () => {
    const result = runPython(`${bridgeRuntimeStub}
bridge_transport = types.ModuleType("bridge_transport")
bridge_transport._make_listen_socket = lambda *_args, **_kwargs: None
bridge_transport._read_json_request = lambda *_args, **_kwargs: {}
bridge_transport._write_json_response = lambda *_args, **_kwargs: None
sys.modules["bridge_transport"] = bridge_transport

load_module(
    "bridge_pool",
    "packages/server/src/modules/hermes/services/bridge/python/bridge_pool.py",
)
server_module = load_module(
    "bridge_server",
    "packages/server/src/modules/hermes/services/bridge/python/bridge_server.py",
)
server = server_module.BridgeServer("tcp://127.0.0.1:0")
server.pool.respond_clarify = lambda clarify_id, response=None, *, answers=None, outcome=None: {
    "clarify_id": clarify_id,
    "received": {"response": response, "answers": answers, "outcome": outcome},
}

structured = server.handle({
    "action": "clarify_respond",
    "clarify_id": "clarify-structured",
    "response": "ignored",
    "answers": {"q0": "A"},
    "outcome": "cancelled",
})
legacy = server.handle({
    "action": "clarify_respond",
    "clarify_id": "clarify-legacy",
    "response": "legacy text",
})
invalid_answers = server.handle({
    "action": "clarify_respond",
    "clarify_id": "clarify-invalid",
    "answers": ["not-a-dict"],
    "outcome": "submitted",
})
try:
    server.handle({"action": "clarify_respond"})
    missing_error = None
except ValueError as exc:
    missing_error = str(exc)

print(json.dumps({
    "structured": structured,
    "legacy": legacy,
    "invalid_answers": invalid_answers,
    "missing_error": missing_error,
}))
`)

    expect(result.structured).toEqual({
      clarify_id: 'clarify-structured',
      received: { response: 'ignored', answers: { q0: 'A' }, outcome: 'cancelled' },
    })
    expect(result.legacy).toEqual({
      clarify_id: 'clarify-legacy',
      received: { response: 'legacy text', answers: null, outcome: null },
    })
    expect(result.invalid_answers).toEqual({
      clarify_id: 'clarify-invalid',
      received: { response: '', answers: null, outcome: 'submitted' },
    })
    expect(result.missing_error).toBe('clarify_id is required')
  })
})
