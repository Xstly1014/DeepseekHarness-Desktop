#!/usr/bin/env node
// @ts-check
/**
 * setup.mjs — wire the Yuuki-Code desktop shell into a DeepseekHarness- checkout.
 *
 * This repository (DeepseekHarness-Desktop) is a *standalone* desktop wrapper.
 * The Electron shell lives in `desktop/` here; to build a Windows installer you
 * must place that `desktop/` inside the harness monorepo and register its
 * `exe-closure` package with the harness pnpm workspace. This script does both,
 * so the README's build chain (`pnpm ... desktop/scripts/build-closure.ts ...`)
 * resolves correctly.
 *
 * Usage:
 *   node setup.mjs <path-to-DeepseekHarness-checkout> [--no-workspace]
 *
 * What it does:
 *   1. Validates the harness path (must contain pnpm-workspace.yaml + package.json).
 *   2. Copies this repo's `desktop/` → <harness>/desktop
 *      (skips node_modules/dist, and skips an already-present 87MB node.exe).
 *   3. Unless --no-workspace: idempotently adds `- desktop/exe-closure` to the
 *      harness pnpm-workspace.yaml `packages:` list, so pnpm links the closure
 *      package locally. Pass --no-workspace in CI to keep the harness lockfile
 *      unchanged (the closure-only build only needs the file-copied node.exe,
 *      not a registered workspace member) so `pnpm install --frozen-lockfile`
 *      stays valid.
 *
 * It never modifies any harness source — only adds the desktop folder and,
 * optionally, one workspace line.
 */

import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

/** Print a step banner. */
const step = (m) => console.log(`\n• ${m}`)
const ok = (m) => console.log(`  ✓ ${m}`)

/** Copy desktop/ into the harness, excluding node_modules/dist, skipping node.exe if present. */
async function copyDesktop(harnessRoot, desktopSrc, desktopDst) {
  step(`Copying desktop/ → ${desktopDst}`)
  await mkdir(desktopDst, { recursive: true })
  const nodeExeDst = join(desktopDst, 'exe-closure', 'node.exe')
  const hasNodeExe = existsSync(nodeExeDst)
  await cp(desktopSrc, desktopDst, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      // Drop build/git noise from the source tree.
      if (src.endsWith('node_modules') || src.endsWith('dist')) return false
      // Skip the huge node.exe if the target already has it (re-run speed).
      if (hasNodeExe && src.endsWith('node.exe')) return false
      return true
    },
  })
  ok(`desktop/ copied${hasNodeExe ? ' (node.exe already present, skipped)' : ''}`)
}

/**
 * Ensure `- desktop/exe-closure` is present in the harness pnpm-workspace.yaml
 * `packages:` list. Inserts it at the end of the packages block if missing.
 */
async function registerWorkspace(harnessRoot) {
  const wsPath = join(harnessRoot, 'pnpm-workspace.yaml')
  step(`Registering desktop/exe-closure in ${wsPath}`)
  const text = await readFile(wsPath, 'utf8')
  if (/^\s*-\s*desktop\/exe-closure\s*$/m.test(text)) {
    ok('desktop/exe-closure already registered')
    return
  }

  const lines = text.split(/\r?\n/)
  const pkgIdx = lines.findIndex((l) => /^packages:\s*$/.test(l))
  if (pkgIdx === -1) throw new Error('pnpm-workspace.yaml has no top-level `packages:` key.')

  // Find the end of the packages block: the next top-level (non-indented) key.
  let end = pkgIdx + 1
  while (end < lines.length && (lines[end] === '' || /^\s+/.test(lines[end]))) end++

  const inject = [
    '  # Deploy root of the Yuuki-Code (Windows Electron) single-file dsh web exe.',
    '  - desktop/exe-closure',
  ]
  lines.splice(end, 0, ...inject)
  await writeFile(wsPath, lines.join('\n'))
  ok('added `- desktop/exe-closure` to packages:')
}

async function main() {
  const args = process.argv.slice(2)
  const noWorkspace = args.includes('--no-workspace')
  const harnessArg = args.find((a) => !a.startsWith('--'))
  if (!harnessArg) {
    console.error('Usage: node setup.mjs <path-to-DeepseekHarness-checkout> [--no-workspace]')
    process.exit(1)
  }
  const harnessRoot = resolve(harnessArg)
  const desktopSrc = join(__dirname, 'desktop')
  const desktopDst = join(harnessRoot, 'desktop')

  console.log('Yuuki-Code Desktop setup')
  console.log(`  harness : ${harnessRoot}`)
  console.log(`  desktop : ${desktopSrc}`)
  console.log(`  workspace-registration: ${noWorkspace ? 'SKIP (--no-workspace)' : 'yes'}`)

  if (!existsSync(harnessRoot)) {
    console.error(`\n✗ Harness path does not exist: ${harnessRoot}`)
    process.exit(1)
  }
  if (!existsSync(join(harnessRoot, 'pnpm-workspace.yaml'))) {
    console.error(`\n✗ ${harnessRoot} does not look like a harness checkout (no pnpm-workspace.yaml).`)
    process.exit(1)
  }
  if (!existsSync(join(harnessRoot, 'package.json'))) {
    console.error(`\n✗ ${harnessRoot} has no package.json.`)
    process.exit(1)
  }
  if (!existsSync(desktopSrc)) {
    console.error(`\n✗ This repo's desktop/ folder is missing (${desktopSrc}).`)
    process.exit(1)
  }

  await copyDesktop(harnessRoot, desktopSrc, desktopDst)
  if (!noWorkspace) await registerWorkspace(harnessRoot)

  // Best-effort cleanup of any stale closure staging from a previous run.
  await rm(join(harnessRoot, 'dist-exe-staging'), { recursive: true, force: true })

  console.log('\n✅ Done. Now, in the harness root, run the build chain:\n')
  console.log('  cd ' + harnessRoot)
  console.log('  pnpm install --config.verify-deps-before-run=false')
  console.log('  pnpm run build')
  console.log('  pnpm exec tsx desktop/scripts/build-closure.ts --closure-only --skip-build')
  console.log('  cd desktop')
  console.log('  npm install')
  console.log('  npm run dist:win')
  console.log('\n  Installer → ' + join(harnessRoot, 'desktop', 'dist', 'Yuuki-Code-Setup-<version>.exe'))
}

await main().catch((err) => {
  console.error(`\n✗ setup failed: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
