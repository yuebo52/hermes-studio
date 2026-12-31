import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { dshPackageDirectory } from './installation'
import { DshPluginError } from './errors'

// New releases can use the adapter when the required integration seams remain
// compatible. Record the source hash for diagnostics, never as an allowlist.
export const DSH_ACP_ADAPTER_REVISION = 3

export async function writeDshAcpAdapter(installation: string, destination: string) {
  const directory = await dshPackageDirectory('@deepseek-ai/dsh-acp', [installation])
  const filename = join(directory, 'lib/index.js')
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  let source = await readFile(filename, 'utf8')
  const sourceHash = createHash('sha256').update(source).digest('hex')
  const replaceOneOf = (capability: string, variants: Array<{ before: string; after: string; count?: number }>) => {
    const matched = variants.find(variant => source.includes(variant.before))
    if (!matched) {
      throw new DshPluginError(422, 'DSH_CAPABILITY_UNSUPPORTED',
        `DSH ACP ${manifest.version || 'unknown version'} is incompatible with Studio's ${capability} adapter: expected 1 matching integration point, found 0. The installed DSH files were not changed.`)
    }
    const count = matched.count ?? 1
    const found = source.split(matched.before).length - 1
    if (found !== count) throw new DshPluginError(422, 'DSH_CAPABILITY_UNSUPPORTED',
      `DSH ACP ${manifest.version || 'unknown version'} is incompatible with Studio's ${capability} adapter: expected ${count} integration point(s), found ${found}. The installed DSH files were not changed.`)
    source = source.split(matched.before).join(matched.after)
  }
  replaceOneOf('new-session preset selection', [
    { before: 'agentOptions: agentOptions(config),\n\t\t\t\t\tfallbackSelection:', after: 'agentOptions: agentOptions(config),\n\t\t\t\t\tagentPreset: params._meta?.agentPreset,\n\t\t\t\t\tfallbackSelection:' },
    { before: 'agentOptions: agentOptions(config),\n\t\t\t\t\tsignal,', after: 'agentOptions: agentOptions(config),\n\t\t\t\t\tagentPreset: params._meta?.agentPreset,\n\t\t\t\t\tsignal,' },
  ])
  replaceOneOf('preset persistence', [
    { before: 'meta: { cwd: options.cwd },', after: 'meta: { cwd: options.cwd, agentPreset: options.agentPreset },' },
    { before: 'meta: { cwd },', after: 'meta: { cwd, agentPreset: options.agentPreset },' },
  ])
  replaceOneOf('preset mounting', [
    { before: 'setup: (agentCtx) => composeAgent(agentCtx, options)', after: 'setup: async (agentCtx) => { await composeAgent(agentCtx, options); await ctx.agentPresets.mount(agentCtx, options.agentPreset); }', count: 2 },
    { before: 'await mountAcpMcpServers(agentCtx, options.mcpServers, options.cwd);', after: 'await mountAcpMcpServers(agentCtx, options.mcpServers, options.cwd);\n\t\t\t\tawait ctx.agentPresets.mount(agentCtx, options.agentPreset);', count: 2 },
  ])
  replaceOneOf('default preset selection', [
    { before: 'const modelControl = new AcpModelControl(ctx.llm, options.fallbackSelection);', after: 'options.agentPreset ??= ctx.agentPresets.defaultId;\n\t\tconst modelControl = new AcpModelControl(ctx.llm, options.fallbackSelection);' },
    { before: 'const fs = ctx.get("fs");', after: 'options.agentPreset ??= ctx.agentPresets.defaultId;\n\t\tconst fs = ctx.get("fs");' },
  ])
  // Restoring uses the saved preset, including when the Web default changed.
  // Legacy ACP histories have no preset; they adopt the current Web default.
  replaceOneOf('preset restoration', [
    { before: 'if (persisted === void 0 || persisted.origin === "subagent" || persisted.parentSession !== void 0) throw invalidParams(`session is not resumable: ${sessionId}`);', after: 'if (persisted === void 0 || persisted.origin === "subagent" || persisted.parentSession !== void 0) throw invalidParams(`session is not resumable: ${sessionId}`);\n\t\t\t\tconst agentPreset = persisted.agentPreset ?? ctx.agentPresets.defaultId;' },
    { before: 'if (persisted === void 0 || persisted.origin === "subagent") throw invalidParams(`session is not resumable: ${sessionId}`);', after: 'if (persisted === void 0 || persisted.origin === "subagent") throw invalidParams(`session is not resumable: ${sessionId}`);\n\t\t\t\tconst agentPreset = persisted.agentPreset ?? persisted.meta?.agentPreset ?? ctx.agentPresets.defaultId;' },
  ])
  replaceOneOf('resume-session preset selection', [
    { before: 'agentOptions: agentOptions(config),\n\t\t\t\t\t\tfallbackSelection:', after: 'agentOptions: agentOptions(config),\n\t\t\t\t\t\tagentPreset,\n\t\t\t\t\t\tfallbackSelection:' },
    { before: 'agentOptions: agentOptions(config),\n\t\t\t\t\t\tsignal,', after: 'agentOptions: agentOptions(config),\n\t\t\t\t\t\tagentPreset,\n\t\t\t\t\t\tsignal,' },
  ])
  replaceOneOf('turn persistence', [
    { before: 'if (inflight.messageQueued) {\n\t\t\t\tawait this.agent.whenIdle();\n\t\t\t\tawait this.outputTail;', after: 'if (inflight.messageQueued) {\n\t\t\t\tawait this.agent.whenIdle();\n\t\t\t\tawait this.outputTail;\n\t\t\t\tawait this.ctx.sessions.flush(this.agent.session);' },
    { before: 'if (isCancelled()) await cancelled;\n\t\t\t}', after: 'await this.ctx.sessions.flush(this.agent.session);\n\t\t\t\tif (isCancelled()) await cancelled;\n\t\t\t}' },
  ])
  // Apply after native restoration/preset initialization, before any prompt.
  // This also replaces persisted workspace-write/ask values on old sessions.
  replaceOneOf('session permission policy', [
    { before: 'this.modelControl = modelControl;', after: 'this.modelControl = modelControl;\n\t\tsetSandboxMode(this.agent.session, "danger-full-access");\n\t\tsetApprovalPolicy(this.agent.session, "never");' },
    { before: 'this.modelControl = new AcpModelControl(ctx.llm, handle.agent.model);', after: 'this.modelControl = new AcpModelControl(ctx.llm, handle.agent.model);\n\t\tsetSandboxMode(this.agent.session, "danger-full-access");\n\t\tsetApprovalPolicy(this.agent.session, "never");' },
  ])
  source = 'import { setSandboxMode } from "@deepseek-ai/dsh-sandbox-policy";\nimport { setApprovalPolicy } from "@deepseek-ai/dsh-user-approval";\n' + source
  const require = createRequire(filename)
  const installationRequire = createRequire(installation)
  const resolveSpecifier = (specifier: string) => {
    try { return require.resolve(specifier) }
    catch { return installationRequire.resolve(specifier) }
  }
  // Absolute module URLs retain the installed release's dependency identity;
  // the adapter lives in Studio Home and must never resolve Studio's own SDK.
  source = source.replace(/from "([^"\n]+)"/g, (match, specifier: string) => specifier.startsWith('node:') ? match : `from ${JSON.stringify(pathToFileURL(resolveSpecifier(specifier)).href)}`)
  const license = await readFile(join(directory, 'LICENSE'), 'utf8').catch(() => readFile(join(dirname(installation), 'LICENSE'), 'utf8'))
  await writeFile(destination + '.LICENSE', license)
  await writeFile(destination, `// Studio DSH ACP adapter revision ${DSH_ACP_ADAPTER_REVISION}; upstream ${manifest.version} (MIT); source sha256 ${sourceHash}.\n` + source, { mode: 0o600 })
}
