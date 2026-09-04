#!/usr/bin/env node
/**
 * Fill in the KV namespace id the Worker is deployed with.
 *
 * `wrangler.jsonc` cannot carry a real id: it differs per Cloudflare account,
 * and the platform API that provisions a namespace answers with its own id,
 * not Cloudflare's (ADR-0002 追記). The build and the deploy run with the same
 * `CLOUDFLARE_API_TOKEN`, so after `vite build` this script asks Cloudflare for
 * the namespace by title and writes its id into the generated
 * `dist/server/wrangler.json` — the file `wrangler deploy` actually reads.
 * A namespace that does not exist yet is created once, under that title.
 *
 * Without a token (a local build, CI's dry run) nothing is touched: the
 * placeholder stays and `wrangler deploy --dry-run` does not mind it.
 *
 * When the token cannot even list namespaces (the platform's deploy token has
 * no KV read scope today), the binding is dropped from the deploy config with
 * a loud warning rather than failing the build: a Worker without the session
 * store still serves the dog run pre-reception, and answers the order screens
 * with 「注文サービスが準備中です」 until KV is wired (ADR-0002 追記).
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

function wrangler(args) {
  const output = execFileSync('npx', ['--yes', 'wrangler', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const start = output.indexOf('[')
  const objectStart = output.indexOf('{')
  const first = start === -1 ? objectStart : objectStart === -1 ? start : Math.min(start, objectStart)
  if (first === -1) throw new Error(`wrangler ${args.join(' ')} printed no JSON`)
  return JSON.parse(output.slice(first))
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
  const listed = wrangler(['kv', 'namespace', 'list'])
  const ids = Object.fromEntries(listed.map((entry) => [entry.title, entry.id]))
  for (const title of Object.values(TITLES)) {
    if (ids[title]) continue
    console.log(`bind-kv: creating KV namespace "${title}"`)
    const created = wrangler(['kv', 'namespace', 'create', title])
    const id = created?.id ?? created?.namespace_id ?? created?.result?.id
    if (typeof id !== 'string' || id === '') {
      throw new Error(`bind-kv: could not read the id of the created namespace "${title}"`)
    }
    ids[title] = id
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
