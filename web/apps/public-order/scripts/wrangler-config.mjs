/**
 * 手元と CI のための wrangler 設定を、マニフェストから起こす。
 *
 * 配備用の設定は control plane が生成し、builder が install / build の前に
 * app directory へ書く（PLT-4203、ADR-0002 の追記）。だから repo は
 * wrangler.jsonc を持たない。ただし手元の道具は設定が無いと動かない——
 * `@cloudflare/vite-plugin` は設定を見つけられないと Cloudflare 環境を
 * 用意せず、`cloudflare:workers` の import が解決できずにビルドが落ちる。
 * `wrangler types` と `wrangler deploy --dry-run` も設定を要求する。
 *
 * 値の出所は tachyon.yml だけにする。ここが manifest と別に値を持つと、
 * この PR が消した bind-kv.mjs と同じ「片方だけ更新されて食い違う」が戻る。
 *
 * 既に設定があるときは何も書かない。配備のビルドでは builder が先に書いて
 * いて、そこには本物の KV namespace id が入っている。上書きすると、注文画面が
 * 空の namespace を見て 503 を返すことになる。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadAll } from 'js-yaml'

/** この行で始まるファイルだけが、前回の実行で書いたものだと分かる。 */
export const MARKER = '// generated from tachyon.yml by scripts/wrangler-config.mjs — do not edit'

/** マニフェスト上のこの Cloud App が、この Worker である。 */
const APP_NAME = 'fieldcafe'

/**
 * KV の id は配備時に control plane が入れる。手元で使う3つのコマンド
 * （vite build / wrangler types / wrangler deploy --dry-run）は
 * Cloudflare へ問い合わせないので、形が合っていれば中身は問われない。
 */
const PLACEHOLDER_KV_ID = '0'.repeat(32)

/**
 * tachyon.yml を読み、Cloud App の宣言（kind: CloudApps）を返す。
 * 同じファイルに OAuth2Client などほかの文書も並ぶので、1 つ目とは決めない。
 */
export function readCloudApps(text) {
  const manifest = loadAll(text).find((doc) => doc?.kind === 'CloudApps')
  if (!manifest) throw new Error('tachyon.yml に kind: CloudApps の文書がありません')
  return manifest
}

/** マニフェストから、この app の宣言を取り出す。 */
export function findApp(manifest, name = APP_NAME) {
  const apps = manifest?.spec?.apps
  if (!Array.isArray(apps)) throw new Error('tachyon.yml に spec.apps がありません')
  const app = apps.find((entry) => entry?.name === name)
  if (!app) throw new Error(`tachyon.yml に ${name} の宣言がありません`)
  return app
}

/**
 * app の宣言を wrangler の設定へ写す。
 *
 * envVars のうち `value` を持つものだけが vars になる。`valueFrom` のものは
 * 配備時に払い出される値なので、手元では持ちようがない。
 */
export function toWranglerConfig(app) {
  const worker = app.worker ?? {}
  const config = { name: app.name }

  if (worker.main) config.main = worker.main
  if (worker.compatibilityDate) config.compatibility_date = worker.compatibilityDate
  if (worker.compatibilityFlags) config.compatibility_flags = worker.compatibilityFlags
  if (worker.observability) config.observability = worker.observability
  if (worker.services?.length) config.services = worker.services.map(entry => ({
    binding: entry.binding, service: entry.service,
    ...(entry.environment ? { environment: entry.environment } : {}),
  }))

  if (worker.durableObjects?.length) config.durable_objects = {
    bindings: worker.durableObjects.map(entry => ({ name: entry.binding, class_name: entry.className })),
  }
  if (worker.migrations?.length) config.migrations = worker.migrations.map(entry => ({
    tag: entry.tag, new_sqlite_classes: entry.newSqliteClasses,
  }))
  const vars = {}
  for (const entry of app.envVars ?? []) {
    if (typeof entry?.value === 'string') vars[entry.name] = entry.value
  }
  if (Object.keys(vars).length > 0) config.vars = vars

  const namespaces = app.kvNamespaces ?? []
  if (namespaces.length > 0) {
    config.kv_namespaces = namespaces.map((entry) => ({
      binding: entry.binding,
      id: PLACEHOLDER_KV_ID,
    }))
  }

  return config
}

/**
 * すでにある設定を上書きしてよいか。
 *
 * よいのは、前回この script が書いたものだけである。builder が置いたものも、
 * 誰かが手で置いたものも、こちらの知らない値を持っている。
 */
export function isOurs(contents) {
  return contents.startsWith(MARKER)
}

function render(config) {
  return `${MARKER}\n${JSON.stringify(config, null, 2)}\n`
}

/** 既定の名前で置かれうる設定。1つでもあれば wrangler はそれを読む。 */
const CONFIG_NAMES = ['wrangler.json', 'wrangler.jsonc', 'wrangler.toml']

export function main() {
  const appDir = dirname(dirname(fileURLToPath(import.meta.url)))
  const repoRoot = join(appDir, '..', '..', '..')

  const foreign = CONFIG_NAMES.map((name) => join(appDir, name))
    .filter((path) => existsSync(path))
    .filter((path) => !(path.endsWith('.jsonc') && isOurs(readFileSync(path, 'utf8'))))

  if (foreign.length > 0) {
    console.log(`wrangler config already present (${foreign.join(', ')}); leaving it alone`)
    return
  }

  const manifest = readCloudApps(readFileSync(join(repoRoot, 'tachyon.yml'), 'utf8'))
  const target = join(appDir, 'wrangler.jsonc')
  writeFileSync(target, render(toWranglerConfig(findApp(manifest))))
  console.log(`wrote ${target} from tachyon.yml`)
}

// テストから読むときは書き出さない。
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main()
