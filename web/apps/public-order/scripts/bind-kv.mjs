#!/usr/bin/env node
/**
 * Fill in the KV namespace id the Worker is deployed with.
 *
 * `wrangler.jsonc` cannot carry a real id: it differs per Cloudflare account
 * (ADR-0002 追記). The build and the deploy run with the same
 * `CLOUDFLARE_API_TOKEN`, which the platform grants the Workers KV Storage
 * scopes, so after `vite build` this script asks Cloudflare for the namespace
 * by title and writes its id into the generated `dist/server/wrangler.json` —
 * the file `wrangler deploy` actually reads. A namespace that does not exist
 * yet is created once, under that title.
 *
 * Without a token (a local build, CI's dry run) nothing is touched: the
 * placeholder stays and `wrangler deploy --dry-run` does not mind it.
 *
 * When the token cannot even list namespaces (a deploy token without the KV
 * scopes), the binding is dropped from the deploy config with a loud warning
 * rather than failing the build: a Worker without the session store still
 * serves the dog run pre-reception, and answers the order screens with
 * 「注文サービスが準備中です」 until KV is wired (ADR-0002 追記).
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CONFIG_PATH = 'dist/server/wrangler.json'
const PLACEHOLDER_PREFIX = 'replace-with-'

/** Titles per binding. The title is what the id is looked up by. */
const TITLES = {
  PUBLIC_ORDER_SESSIONS: 'field-cafe-public-order-sessions',
}

/**
 * Pure: the first complete JSON value in wrangler's output, ignoring the
 * banner before it and any prose after it. `wrangler kv namespace list`
 * prints bare JSON, but `create` follows its JSON with "add this to your
 * config" instructions, which `JSON.parse` on the whole tail rejects.
 */
export function firstJsonValue(output) {
  const start = [output.indexOf('['), output.indexOf('{')].filter((i) => i !== -1)
  if (start.length === 0) return undefined
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = Math.min(...start); i < output.length; i++) {
    const ch = output[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '[' || ch === '{') depth++
    else if (ch === ']' || ch === '}') {
      depth--
      if (depth === 0) return JSON.parse(output.slice(Math.min(...start), i + 1))
    }
  }
  return undefined
}

function wrangler(args) {
  const output = execFileSync('npx', ['--yes', 'wrangler', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const value = firstJsonValue(output)
  if (value === undefined) throw new Error(`wrangler ${args.join(' ')} printed no JSON`)
  return value
}

/** Pure: the ids by title from a `wrangler kv namespace list` result. */
export function idsByTitle(listed) {
  if (!Array.isArray(listed)) return {}
  return Object.fromEntries(
    listed
      .filter((entry) => typeof entry?.title === 'string' && typeof entry?.id === 'string')
      .map((entry) => [entry.title, entry.id]),
  )
}

/** Pure: the config with every placeholder id replaced from `ids` by title. */
export function bindNamespaces(config, ids) {
  const namespaces = Array.isArray(config.kv_namespaces) ? config.kv_namespaces : []
  const missing = []
  const bound = namespaces.map((entry) => {
    if (typeof entry.id === 'string' && !entry.id.startsWith(PLACEHOLDER_PREFIX)) return entry
    const title = TITLES[entry.binding]
    const id = title ? ids[title] : undefined
    if (!id) {
      missing.push(entry.binding)
      return entry
    }
    return { ...entry, id }
  })
  return { config: { ...config, kv_namespaces: bound }, missing }
}

function resolveIds() {
  let ids = idsByTitle(wrangler(['kv', 'namespace', 'list']))
  const missing = Object.values(TITLES).filter((title) => !ids[title])
  for (const title of missing) {
    console.log(`bind-kv: creating KV namespace "${title}"`)
    // The create output's shape has changed across wrangler versions, so the
    // id is taken from a fresh list rather than from the create output.
    wrangler(['kv', 'namespace', 'create', title])
  }
  if (missing.length > 0) ids = idsByTitle(wrangler(['kv', 'namespace', 'list']))
  for (const title of missing) {
    if (!ids[title]) throw new Error(`bind-kv: namespace "${title}" was created but is not listed`)
  }
  return ids
}

/** Pure: the config with every still-placeholder binding removed. */
export function dropUnboundNamespaces(config) {
  const namespaces = Array.isArray(config.kv_namespaces) ? config.kv_namespaces : []
  const dropped = namespaces
    .filter((entry) => typeof entry.id !== 'string' || entry.id.startsWith(PLACEHOLDER_PREFIX))
    .map((entry) => entry.binding)
  return {
    config: { ...config, kv_namespaces: namespaces.filter((entry) => !dropped.includes(entry.binding)) },
    dropped,
  }
}

function main() {
  if (!process.env.CLOUDFLARE_API_TOKEN) {
    console.log('bind-kv: no CLOUDFLARE_API_TOKEN, leaving the placeholder ids in place')
    return
  }
  const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))

  let ids
  try {
    ids = resolveIds()
  } catch (error) {
    const { config: stripped, dropped } = dropUnboundNamespaces(config)
    console.warn(`bind-kv: WARNING could not resolve KV namespaces (${error.message.split('\n')[0]})`)
    console.warn(`bind-kv: WARNING deploying WITHOUT binding(s) ${dropped.join(', ')}; the order screens will answer 準備中 until KV is wired`)
    writeFileSync(CONFIG_PATH, `${JSON.stringify(stripped, null, 2)}\n`)
    return
  }

  const { config: bound, missing } = bindNamespaces(config, ids)
  if (missing.length > 0) {
    throw new Error(`bind-kv: no namespace title known for binding(s) ${missing.join(', ')}`)
  }
  writeFileSync(CONFIG_PATH, `${JSON.stringify(bound, null, 2)}\n`)
  for (const entry of bound.kv_namespaces) {
    console.log(`bind-kv: ${entry.binding} -> ${entry.id}`)
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main()
}
