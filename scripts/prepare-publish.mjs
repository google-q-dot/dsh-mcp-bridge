#!/usr/bin/env node
/**
 * Build a publish-ready copy of this bundle for npm / dsh-market.
 *
 * The working checkout must stay installable as the profile's linked
 * `@local/dsh-mcp-bridge` row, so this script never edits the checkout: it copies
 * the publishable files into `dist/publish/<name>` and rewrites the two places
 * that carry the package identity:
 *
 *   - `package.json` `name` (and repository/author/publishConfig metadata)
 *   - `cordis.patch.yml` row `name`, which the Loader resolves through the
 *     installed profile's node_modules and must therefore equal the npm name.
 *
 * Usage:
 *   node scripts/prepare-publish.mjs --name dsh-mcp-bridge-server \
 *     --repository https://github.com/OWNER/dsh-mcp-bridge [--author NAME] [--pack]
 */

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Parse `--flag value` pairs. */
function parseArgs(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) out[key] = true
    else {
      out[key] = next
      index += 1
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const name = typeof args.name === 'string' ? args.name : 'dsh-mcp-bridge-server'
const repository = typeof args.repository === 'string' ? args.repository.replace(/\/$/, '') : 'https://github.com/OWNER/dsh-mcp-bridge'
const author = typeof args.author === 'string' ? args.author : undefined

if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error(`invalid npm name: ${name}`)
if (name === pkg.name || name.startsWith('@local/')) throw new Error('the publish name must be a public name, not the local link name')
if (!/^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(repository)) throw new Error(`repository must be https://github.com/<owner>/<repo>: ${repository}`)

const out = resolve(root, typeof args.out === 'string' ? args.out : join('dist', 'publish', name))
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

/** Copy one file or directory tree. */
function copy(relative) {
  const source = join(root, relative)
  if (!existsSync(source)) throw new Error(`missing publish file: ${relative}`)
  cpSync(source, join(out, relative), { recursive: true })
}

for (const entry of ['index.js', 'cordis.patch.yml', 'src', 'bin', 'locale', 'docs', 'icon.svg', 'README.md', 'LICENSE']) copy(entry)

// package.json: public identity. `private` would make `npm publish` refuse the tarball.
const published = {
  ...pkg,
  name,
  version: pkg.version,
  description: pkg.description,
  private: undefined,
  repository: { type: 'git', url: `git+${repository}.git` },
  homepage: `${repository}#readme`,
  bugs: { url: `${repository}/issues` },
  ...(author === undefined ? {} : { author }),
  files: ['index.js', 'cordis.patch.yml', 'src', 'bin', 'locale/*.json', 'docs', 'icon.svg', 'README.md', 'LICENSE'],
  publishConfig: { access: 'public' },
  // The published tarball ships no test/ or scripts/, so its development scripts would be broken.
  scripts: {},
}
delete published.private
writeFileSync(join(out, 'package.json'), `${JSON.stringify(published, null, 2)}\n`)

// The Loader resolves the row by package name at runtime, so the row must match the npm name.
const patchPath = join(out, 'cordis.patch.yml')
const patch = readFileSync(patchPath, 'utf8')
const rowName = pkg.name
if (!patch.includes(`name: '${rowName}'`)) throw new Error(`cordis.patch.yml does not name ${rowName}`)
writeFileSync(patchPath, patch.replace(`name: '${rowName}'`, `name: '${name}'`))

// README: the checkout documents the published name already; keep it in sync if a different name is chosen.
const readmePath = join(out, 'README.md')
let readme = readFileSync(readmePath, 'utf8')
readme = readme.split('dsh-mcp-bridge-server').join(name)
writeFileSync(readmePath, readme)

console.log(`publish stage: ${out}`)
console.log(`  name: ${name}`)
console.log(`  repository: ${repository}`)
console.log(`  files: ${readdirSync(out).sort().join(', ')}`)

if (args.pack === true) {
  const listing = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: out, encoding: 'utf8' })
  const [summary] = JSON.parse(listing)
  console.log(`  tarball: ${summary.filename}`)
  console.log(`  package size: ${summary.size} bytes, unpacked: ${summary.unpackedSize} bytes, ${summary.entryCount} files`)
  for (const file of summary.files) console.log(`    ${file.path}`)
}
