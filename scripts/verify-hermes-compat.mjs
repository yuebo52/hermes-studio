#!/usr/bin/env node
import { execFileSync } from 'node:child_process'

const DEFAULT_IMAGE = process.env.WEBUI_IMAGE || 'hermes-web-ui-local:latest'

function parseArgs(argv) {
  let image = DEFAULT_IMAGE
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--image' && argv[i + 1]) {
      image = argv[i + 1]
      i += 1
    } else if (arg.startsWith('--image=')) {
      image = arg.slice('--image='.length)
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/verify-hermes-compat.mjs [--image <docker-image>]')
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return { image }
}

function dockerRun(image, entrypoint, args, opts = {}) {
  const dockerArgs = ['run', '--rm']
  if (opts.workdir) {
    dockerArgs.push('--workdir', opts.workdir)
  }
  if (opts.env) {
    for (const [key, value] of Object.entries(opts.env)) {
      dockerArgs.push('-e', `${key}=${value}`)
    }
  }
  dockerArgs.push('--entrypoint', entrypoint, image, ...args)
  return execFileSync('docker', dockerArgs, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeout ?? 120_000,
  })
}

const results = []

function record(status, name, detail = '') {
  results.push({ status, name, detail })
  const suffix = detail ? ` — ${detail}` : ''
  console.log(`[${status}] ${name}${suffix}`)
}

function runCheck(name, fn) {
  try {
    const res = fn()
    if (res && typeof res === 'object' && res.status) {
      record(res.status, name, res.detail || '')
    } else {
      record('PASS', name, typeof res === 'string' ? res : '')
    }
  } catch (error) {
    const err = error
    const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : ''
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : ''
    const detail = [err.message, stdout, stderr].filter(Boolean).join(' | ').slice(0, 600)
    record('FAIL', name, detail)
  }
}

const { image } = parseArgs(process.argv.slice(2))
console.log(`Verifying Hermes Agent compatibility for image: ${image}\n`)

// 1. Runtime & preinstalled dependencies
runCheck('Runtime & Preinstalled Dependencies', () => {
  const hermesVersion = dockerRun(image, '/opt/hermes/.venv/bin/hermes', ['--version']).trim().split('\n')[0]
  const nodeVersion = dockerRun(image, 'node', ['-v']).trim()
  const ffmpegLine = dockerRun(image, 'ffmpeg', ['-version']).trim().split('\n')[0]
  const unzipLine = dockerRun(image, 'unzip', ['-v']).trim().split('\n')[0]
  const pyDeps = dockerRun(image, '/opt/hermes/.venv/bin/python', [
    '-c',
    'import edge_tts, lark_oapi, json; print(json.dumps({"edge_tts": edge_tts.__version__, "lark_oapi": "ok"}))',
  ]).trim()
  const sharpOut = dockerRun(image, 'node', [
    '-e',
    'const sharp = require("sharp"); console.log(JSON.stringify(sharp.versions))',
  ], { workdir: '/app' }).trim()
  const ptyOut = dockerRun(image, 'node', [
    '-e',
    'const pty = require("node-pty"); if (typeof pty.spawn !== "function") throw new Error("node-pty spawn missing"); console.log("ok")',
  ], { workdir: '/app' }).trim()
  return `${hermesVersion} | node ${nodeVersion} | ${ffmpegLine} | ${unzipLine} | py=${pyDeps} | node-pty=${ptyOut} | sharp=${sharpOut}`
})

// 2. Python bridge symbol & hook contract
runCheck('Python Bridge Symbol & Hook Contract', () => {
  const script = [
    'import inspect, json, os, sys',
    'sys.path.insert(0, "/opt/hermes")',
    'sys.path.insert(0, "/app/dist/server/agent-bridge/python")',
    'os.makedirs("/tmp/hermes-compat-home", exist_ok=True)',
    'open("/tmp/hermes-compat-home/config.yaml", "w").write("model:\\n  default: openai/gpt-4o-mini\\n  provider: openai\\n")',
    'os.environ["HERMES_HOME"] = "/tmp/hermes-compat-home"',
    'import run_agent, bridge_runtime, bridge_pool, bridge_server',
    'cls = run_agent.AIAgent',
    'required_methods = ["_execute_tool_calls", "_persist_session", "_compress_context", "_build_system_prompt", "_emit_auxiliary_failure", "interrupt", "steer", "run_conversation"]',
    'missing = [m for m in required_methods if not callable(getattr(cls, m, None))]',
    'if missing:',
    '    raise RuntimeError(f"Missing AIAgent methods: {missing}")',
    'bg_mod = bridge_pool._import_async_delegation()',
    'if not hasattr(bg_mod, "list_async_delegations"):',
    '    raise RuntimeError("async_delegation module missing list_async_delegations")',
    'servers, lock, loop_fn, discover_fn, register_fn = bridge_server._resolve_mcp_runtime()',
    'if servers is None or lock is None or not callable(loop_fn) or not callable(discover_fn) or not callable(register_fn):',
    '    raise RuntimeError("MCP runtime resolved invalid objects")',
    'pool = bridge_pool.AgentPool()',
    'sess = pool.get_or_create("compat-s1")',
    'if not sess.boundary_supported:',
    '    raise RuntimeError(f"boundary_supported is False: {sess.boundary_error}")',
    'print(json.dumps({"boundary_supported": sess.boundary_supported, "async_delegation_module": bg_mod.__name__, "mcp_servers_type": type(servers).__name__}))',
  ].join('\n')
  const out = dockerRun(image, '/opt/hermes/.venv/bin/python', ['-c', script]).trim()
  const lines = out.split('\n')
  const payload = JSON.parse(lines[lines.length - 1])
  if (!payload.boundary_supported) {
    throw new Error('Expected boundary_supported=true')
  }
  return `boundary_supported=${payload.boundary_supported} | async_delegation=${payload.async_delegation_module} | mcp_servers=${payload.mcp_servers_type}`
})

// 3. Live Bridge Server smoke test
runCheck('Live Bridge Server Smoke Test', () => {
  const script = [
    'import json, os, sys, threading, time',
    'sys.path.insert(0, "/opt/hermes")',
    'sys.path.insert(0, "/app/dist/server/agent-bridge/python")',
    'os.makedirs("/tmp/hermes-compat-home", exist_ok=True)',
    'open("/tmp/hermes-compat-home/config.yaml", "w").write("model:\\n  default: openai/gpt-4o-mini\\n  provider: openai\\n")',
    'os.environ["HERMES_HOME"] = "/tmp/hermes-compat-home"',
    'import hermes_bridge',
    'sock_path = "/tmp/compat-bridge.sock"',
    'endpoint = f"ipc://{sock_path}"',
    'srv = hermes_bridge.BridgeServer(endpoint)',
    'thread = threading.Thread(target=srv.serve_forever, daemon=True)',
    'thread.start()',
    'try:',
    '    for _ in range(50):',
    '        if os.path.exists(sock_path):',
    '            break',
    '        time.sleep(0.1)',
    '    ping = hermes_bridge._send_bridge_request(endpoint, {"action": "ping"}, 15.0)',
    '    mcp = hermes_bridge._send_bridge_request(endpoint, {"action": "mcp_list"}, 15.0)',
    '    est = hermes_bridge._send_bridge_request(endpoint, {"action": "context_estimate", "session_id": "compat-s1", "messages": [{"role": "user", "content": "hi"}]}, 30.0)',
    '    print(json.dumps({"ping": ping, "mcp": mcp, "est": {"ok": est.get("ok"), "tool_count": est.get("tool_count"), "token_count": est.get("token_count")}}))',
    'finally:',
    '    srv._stop.set()',
    '    thread.join(timeout=5)',
  ].join('\n')
  const out = dockerRun(image, '/opt/hermes/.venv/bin/python', ['-c', script]).trim()
  const lines = out.split('\n')
  const data = JSON.parse(lines[lines.length - 1])
  if (!data.ping?.ok || !data.ping?.pong) {
    throw new Error(`ping failed: ${JSON.stringify(data.ping)}`)
  }
  if (!data.mcp?.ok || data.mcp?.runtime_available === false) {
    throw new Error(`mcp_list failed or runtime unavailable: ${JSON.stringify(data.mcp)}`)
  }
  if (!data.est?.ok || !(data.est?.tool_count > 0)) {
    throw new Error(`context_estimate failed: ${JSON.stringify(data.est)}`)
  }
  return `ping=ok | mcp_list=ok (runtime_available=${data.mcp.runtime_available ?? 'true'}) | context_estimate tools=${data.est.tool_count} tokens=${data.est.token_count}`
})

// 4. SQLite state.db read & FTS compatibility
runCheck('SQLite state.db Read & FTS Compatibility', () => {
  const pyScript = [
    'import json, os, pathlib, warnings',
    'os.makedirs("/tmp/hermes-compat-db", exist_ok=True)',
    'with warnings.catch_warnings(record=True) as caught:',
    '    warnings.simplefilter("always")',
    '    from hermes_state import SessionDB',
    '    dbp = pathlib.Path("/tmp/hermes-compat-db/state.db")',
    '    sdb = SessionDB(db_path=dbp)',
    '    sdb.create_session(session_id="compat-test-1", source="cli", model="gpt-4o-mini")',
    '    sdb.append_message(session_id="compat-test-1", role="user", content="hello compat")',
    '    sdb.append_message(session_id="compat-test-1", role="assistant", content="hi there")',
    '    sdb.close()',
    'deprecations = [str(w.message) for w in caught if issubclass(w.category, DeprecationWarning)]',
    'print(json.dumps({"db": str(dbp), "deprecations": deprecations}))',
  ].join('\n')

  const combined = dockerRun(image, '/bin/bash', [
    '-c',
    'PY_OUT=$(/opt/hermes/.venv/bin/python -c "$1") && NODE_OUT=$(node -e "$2") && printf "%s\\n%s\\n" "$PY_OUT" "$NODE_OUT"',
    '--',
    pyScript,
    [
      'const { DatabaseSync } = require("node:sqlite");',
      'const db = new DatabaseSync("/tmp/hermes-compat-db/state.db", { readOnly: true });',
      'const sessions = db.prepare("SELECT id, source, model, started_at, ended_at, message_count, title, parent_session_id, input_tokens, output_tokens FROM sessions").all();',
      'const messages = db.prepare("SELECT id, session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp, reasoning, reasoning_content FROM messages").all();',
      'const fts = db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?").all("compat");',
      'db.close();',
      'console.log(JSON.stringify({ sessions: sessions.length, messages: messages.length, fts: fts.length }));',
    ].join('\n'),
  ]).trim()
  const lines = combined.split('\n')
  const pyRes = JSON.parse(lines[lines.length - 2])
  const nodeRes = JSON.parse(lines[lines.length - 1])
  if (nodeRes.sessions !== 1 || nodeRes.messages !== 2 || nodeRes.fts !== 1) {
    throw new Error(`Unexpected query counts: ${JSON.stringify(nodeRes)}`)
  }
  const base = `sessions=${nodeRes.sessions} messages=${nodeRes.messages} fts=${nodeRes.fts}`
  if (pyRes.deprecations.length > 0) {
    return {
      status: 'WARN',
      detail: `${base} | DeprecationWarning: ${pyRes.deprecations[0]}`,
    }
  }
  return base
})

// 5. CLI subcommand & gateway contract
runCheck('CLI Subcommand & Gateway Contract', () => {
  const gwHelp = dockerRun(image, '/opt/hermes/.venv/bin/hermes', ['gateway', 'run', '--help'])
  if (!gwHelp.includes('--replace')) {
    throw new Error('hermes gateway run --help does not advertise --replace')
  }
  const svcMgr = dockerRun(image, '/opt/hermes/.venv/bin/python', [
    '-c',
    'from hermes_cli.service_manager import detect_service_manager; print(detect_service_manager())',
  ]).trim()
  if (svcMgr === 's6') {
    throw new Error('detect_service_manager() returned s6; gateway run --replace may be redirected')
  }
  const subcommands = ['profile', 'cron', 'mcp', 'sessions']
  for (const sub of subcommands) {
    dockerRun(image, '/opt/hermes/.venv/bin/hermes', [sub, '--help'])
  }
  return `gateway --replace=ok | service_manager=${svcMgr} | subcommands=${subcommands.join(',')}`
})

const failed = results.filter((r) => r.status === 'FAIL').length
const warned = results.filter((r) => r.status === 'WARN').length
const passed = results.filter((r) => r.status === 'PASS').length
console.log(`\nSummary: ${passed} passed, ${warned} warned, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
