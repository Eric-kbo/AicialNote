// Bundles the MCP server into one file with everything it needs inside. The published package therefore has no
// dependencies: `npx aicialnote-mcp` downloads one file and runs it.
import { chmodSync, copyFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const outfile = join(here, 'dist/aicialnote-mcp.mjs')
const { version } = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))

await build({
  entryPoints: [join(here, 'src/cli.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  banner: { js: '#!/usr/bin/env node' },
  legalComments: 'none',
  // The one place the version is written is package.json.
  define: { __AICIALNOTE_MCP_VERSION__: JSON.stringify(version) },
})
chmodSync(outfile, 0o755)
// npm only packs a licence that lies next to package.json. The copy is git-ignored.
copyFileSync(join(here, '../../LICENSE'), join(here, 'LICENSE'))
console.log(`Built ${outfile} (${version})`)
