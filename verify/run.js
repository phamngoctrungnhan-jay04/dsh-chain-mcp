#!/usr/bin/env node
// Runs verification cases against a real MCP server, one DSH headless run per case, with
// chain-guard, chain-sensor and a scripted approver loaded. Each case is judged on what DSH emitted,
// what a person would have been asked, and what the system itself recorded.
//
// Usage: node verify/run.js <suite.js> [--only V01,V05] [--slow] [--model gpt-5.4-mini] [--runs 1]
// Needs: DSH_BIN (default: dsh on PATH) and whatever the suite's env() needs (model key, MCP token).
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

const PACK = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? fallback : args[index + 1]
}
const VALUED = new Set(['--only', '--model', '--runs'])
const suitePath = args.find((arg, index) => !arg.startsWith('--') && !VALUED.has(args[index - 1]))
if (!suitePath) {
  console.error('usage: node verify/run.js <suite.js> [--only V01,V05] [--slow] [--model id] [--runs n]')
  process.exit(2)
}
const only = flag('only', '')?.split(',').filter(Boolean) ?? []
const slow = args.includes('--slow')
const model = flag('model', 'gpt-5.4-mini')
const runs = Number(flag('runs', '1'))
const dshBin = process.env.DSH_BIN ?? 'dsh'

const suite = (await import(pathToFileURL(resolve(suitePath)).href)).default
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')
const work = join(PACK, 'verify', '.runs', stamp)
mkdirSync(work, { recursive: true })
const env = { ...process.env, ...(await suite.env()) }
const facts = await suite.preflight()
console.log(`${suite.name} · model ${model} · ${Object.entries(facts).map(([key, value]) => `${key}=${value}`).join(' ')}`)

const results = []
for (const testCase of suite.cases) {
  if (only.length > 0 && !only.includes(testCase.id)) continue
  for (let run = 1; run <= runs; run += 1) {
    const label = runs > 1 ? `${testCase.id}#${run}` : testCase.id
    const skip = (testCase.slow && !slow && 'slow case; pass --slow') || testCase.requires?.(facts)
    if (skip) {
      results.push({ id: label, title: testCase.title, verdict: 'SKIP', checks: [], note: skip })
      console.log(`  SKIP  ${label} ${testCase.title} — ${skip}`)
      continue
    }
    const result = await runCase(testCase, label)
    results.push(result)
    const failed = result.checks.filter((check) => !check.ok)
    console.log(`  ${result.verdict.padEnd(4)}  ${label} ${testCase.title}${failed.length ? ` — ${failed.map((check) => check.what).join('; ')}` : ''}`)
  }
}

const counts = Object.fromEntries(['PASS', 'FAIL', 'SKIP'].map((verdict) => [verdict, results.filter((r) => r.verdict === verdict).length]))
const report = { suite: suite.name, model, at: new Date().toISOString(), facts, counts, results }
const reportPath = join(PACK, 'verify', 'reports', `${suite.id}-${stamp}.json`)
mkdirSync(dirname(reportPath), { recursive: true })
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
console.log(`\n${counts.PASS} pass, ${counts.FAIL} fail, ${counts.SKIP} skip · report ${reportPath}`)
process.exit(counts.FAIL > 0 ? 1 : 0)

async function runCase(testCase, label) {
  const dir = join(work, label)
  mkdirSync(dir, { recursive: true })
  const approvals = join(dir, 'approvals.jsonl')
  writeFileSync(approvals, '')
  const policyRaw = parseYaml(readFileSync(suite.policy, 'utf8'))
  const policyPath = join(dir, 'chain-policy.yaml')
  writeFileSync(policyPath, stringifyYaml(testCase.policy ? testCase.policy(structuredClone(policyRaw)) : policyRaw))
  const overlay = join(dir, 'cordis.verify.yml')
  writeFileSync(
    overlay,
    stringifyYaml([
      {
        insert: [
          { id: 'chain-guard', name: join(PACK, 'packages/chain-guard/src/index.js'), config: { policy: policyPath } },
          { id: 'chain-sensor', name: join(PACK, 'packages/chain-sensor/src/index.js'), config: { policy: policyPath } },
          { id: 'chain-redact', name: join(PACK, 'packages/chain-redact/src/index.js'), config: { policy: policyPath } },
          { id: 'verify-approver', name: join(PACK, 'verify/approver.mjs'), config: { decision: testCase.approval ?? 'none', log: approvals } },
        ],
      },
      { id: 'agent-default-model', config: { provider: 'openai', model } },
      { id: 'llm-pi-ai', config: { providers: { openai: { apiKeyEnv: 'OPENAI_API_KEY' } } } },
    ]) + suite.mcpRowsYaml(),
  )
  const since = new Date(Date.now() - 1000).toISOString()
  const ctx = { label, code: (prefix) => `${prefix}${label.replace(/\W/g, '')}${stamp.slice(-6)}` }
  const events = []
  let sessionId
  for (const turn of testCase.turns(ctx)) {
    const step = typeof turn === 'string' ? { prompt: turn } : turn
    if (step.waitMs) await new Promise((done) => setTimeout(done, step.waitMs))
    // A `bare` case runs outside the project, without AGENTS.md or skills: it stands for a careless or
    // prompt-injected agent, so the plugins are tested on calls a well-guided model would not make.
    const cwd = testCase.bare ? dir : suite.workdir
    const out = await dsh(['--profile', 'headless', '--patch', overlay, '--approval-policy', 'ask', '--json', ...(sessionId ? ['--session-id', sessionId] : []), step.prompt], dir, cwd)
    for (const line of out.split('\n')) {
      if (!line.startsWith('{')) continue
      try {
        const event = JSON.parse(line)
        events.push(event)
        if (event.type === 'session') sessionId = event.sessionId
      } catch {
        // diagnostics, not events
      }
    }
  }
  const asked = readFileSync(approvals, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const view = digest(events)
  let checks
  try {
    checks = await testCase.check({ ...view, asked, since, observe: suite.observe, ctx, sessionLog: () => readSessionLog(sessionId) })
  } catch (error) {
    checks = [{ ok: false, what: `check threw: ${error instanceof Error ? error.message : error}` }]
  }
  writeFileSync(join(dir, 'events.jsonl'), events.map((event) => JSON.stringify(event)).join('\n'))
  return { id: label, title: testCase.title, verdict: checks.every((check) => check.ok) ? 'PASS' : 'FAIL', checks, session: sessionId, final: view.final?.text ?? null }
}

/** Pair tool calls with their results and keep what cases check. */
function digest(events) {
  const calls = new Map()
  for (const event of events) {
    if (event.type === 'tool_call') calls.set(event.callId, { tool: event.tool, input: event.input })
    if (event.type === 'tool_result' && calls.has(event.callId)) Object.assign(calls.get(event.callId), { status: event.status, result: event.result ?? '', error: event.error })
  }
  const tools = [...calls.values()].map((call) => ({ ...call, raw: call.tool?.replace(/^mcp__[^_]+__/, '') }))
  return { tools, final: events.findLast((event) => event.type === 'final'), events }
}

/** The persisted session log, as DSH wrote it (zstd-compressed JSONL under $DSH_HOME/sessions). */
async function readSessionLog(sessionId) {
  const home = env.DSH_HOME
  if (!home || !sessionId) return ''
  const { execFileSync } = await import('node:child_process')
  const files = execFileSync('find', [join(home, 'sessions'), '-path', `*${sessionId}*`, '-name', 'session.v*.jsonl*'], { encoding: 'utf8' }).split('\n').filter(Boolean)
  return files.map((file) => (file.endsWith('.zstd') ? execFileSync('zstd', ['-dcq', file], { encoding: 'utf8' }) : readFileSync(file, 'utf8'))).join('\n')
}

function dsh(argv, logDir, cwd) {
  return new Promise((done) => {
    const child = spawn(dshBin, argv, { cwd, env })
    let stdout = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => appendFileSync(join(logDir, 'stderr.log'), chunk))
    child.on('close', () => done(stdout))
  })
}

export {}
