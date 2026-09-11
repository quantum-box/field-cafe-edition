import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { load } from 'js-yaml'
import { findApp, toWranglerConfig, MARKER } from '../../public-order/scripts/wrangler-config.mjs'
const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = load(readFileSync(new URL('../../../../tachyon.yml', import.meta.url), 'utf8'))
const target = `${root}wrangler.jsonc`
if (['wrangler.json', 'wrangler.toml'].some(name => existsSync(`${root}${name}`)) || (existsSync(target) && !readFileSync(target, 'utf8').startsWith(MARKER))) {
  console.log('Preserving deployment-generated Wrangler configuration')
} else {
  writeFileSync(target, `${MARKER}\n${JSON.stringify(toWranglerConfig(findApp(manifest, 'fieldcafe-order-bff')), null, 2)}\n`)
}
