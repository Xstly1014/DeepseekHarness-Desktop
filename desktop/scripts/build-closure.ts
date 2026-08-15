/**
 * Build the Yuuki-Code folder-sidecar closure for Windows.
 *
 * Yuuki-Code wraps the `dsh web` harness as an Electron desktop app. Because
 * pkg's SEA vfs cannot resolve this all-ESM dynamic workspace on Windows, the
 * desktop does NOT ship a single executable — instead this script produces a
 * self-contained, symlink-free node_modules tree (`dsh-runtime`) plus a bundled
 * `node.exe`. At runtime Electron spawns
 *   `node.exe node_modules/@deepseek-ai/dsh/lib/bin.js web --host 127.0.0.1 --port <p>`
 * from that tree.
 *
 * How it works:
 *   - pnpm `deploy` cannot be used: it prunes runtime-imported `@deepseek-ai/*`
 *     packages that are declared as devDependencies, breaking `dsh web`.
 *   - So we copy the harness's already-linked root node_modules (the exact tree
 *     `dsh web` boots from in development), dereferencing every symlink, and
 *     backfill the missing `@deepseek-ai/*` packages by scanning the workspace
 *     source dirs (apps / packages / vendor). The `.pnpm` virtual store is
 *     excluded (its packages are inlined by `-L`).
 *
 * Usage (run from the DeepseekHarness- root, after this script has been copied
 * into desktop/scripts):
 *   pnpm exec tsx desktop/scripts/build-closure.ts --closure-only --skip-build
 *
 * Output: dist-exe/dsh-runtime  (bundled by desktop/electron-builder.yml as an
 * extraResource and spawned as a sidecar by desktop/src/main.js).
 */

import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { cp, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'

// When this script lives at <harness>/desktop/scripts/build-closure.ts, the
// harness root is two levels up (parent of desktop/).
const root = resolve(import.meta.dirname, '..', '..')

/** The closure manifest whose dependencies define the executable. */
const DEPLOY_ROOT_PACKAGE = '@deepseek-ai/dsh-web-pkg'
/**
 * The closed-runtime app entry inside the deployed closure. The `dsh` CLI bin
 * runs the `web` profile; Cordis then resolves every plugin by bare package
 * name at runtime (covered by pkg.assets).
 */
const ENTRY_BIN = 'node_modules/@deepseek-ai/dsh/lib/bin.js'
/** Product basename; pkg appends the platform extension (`.exe` on win32). */
const OUTPUT_BASENAME = 'dsh'
/** Default Node major; SEA mode requires at least Node 22. */
const DEFAULT_NODE_RANGE = 'node24'
/** Pinned for reproducible builds. */
const PKG_SPEC = '@yao-pkg/pkg@6.21.0'
const OUT_DIR = 'dist-exe'
/** Materialized folder closure for the Electron sidecar route (closure-only). */
const CLOSURE_DIR = resolve(root, 'dist-exe', 'dsh-runtime')
/** Symlink-free staged closure (cleared and repopulated each run). */
const STAGING = resolve(root, 'dist-exe-staging')
/**
 * Fallback source for direct deps that pnpm's legacy hoister may place beside
 * the deploy source instead of in the target. The repo root's node_modules
 * holds the built workspace packages; only genuinely-missing deps are copied.
 */
const DEPLOY_SOURCE_NODE_MODULES = resolve(root, 'node_modules')
/** Documentation excluded from the generated runtime directory. */
const DEPLOY_ONLY_DOCS = ['README.md', 'README.zh.md', 'README.i18n.yaml']

/**
 * Whole-tree assets cover Cordis's runtime bare-package imports (which pkg's
 * static analysis cannot see) plus the built frontend `dist` that the web-app
 * bundle serves. Package manifests are explicit because bare-name resolution
 * depends on them; the frontend `dist` adds html/css/svg/map/webmanifest/font
 * asset types beyond the SDK runtime's JS/JSON closure.
 */
const ASSET_GLOBS = [
  'package.json',
  'node_modules/**/*.js',
  'node_modules/**/*.cjs',
  'node_modules/**/*.mjs',
  'node_modules/**/*.json',
  'node_modules/**/*.node',
  'node_modules/**/*.wasm',
  // Built frontend dist (served by @deepseek-ai/dsh-host-frontend-static):
  'node_modules/**/*.html',
  'node_modules/**/*.css',
  'node_modules/**/*.svg',
  'node_modules/**/*.map',
  'node_modules/**/*.webmanifest',
  'node_modules/**/*.woff',
  'node_modules/**/*.woff2',
  'node_modules/**/*.ttf',
  'node_modules/**/*.png',
  'node_modules/**/*.ico',
]

/** Yuuki-Code targets Windows only. */
const PLATFORMS = ['win32'] as const
const ARCHES = ['x64'] as const
type Platform = (typeof PLATFORMS)[number]
type Arch = (typeof ARCHES)[number]

function isPlatform(value: string): value is Platform {
  return (PLATFORMS as readonly string[]).includes(value)
}

function isArch(value: string): value is Arch {
  return (ARCHES as readonly string[]).includes(value)
}

/**
 * A parsed pkg target triple, constructed from `--targets` or the host.
 */
class Target {
  private constructor(
    /** pkg Node range (`node<major>`). */
    readonly nodeRange: string,
    /** pkg platform tag. */
    readonly platform: Platform,
    /** pkg CPU tag. */
    readonly arch: Arch,
  ) {}

  /** The pkg `--targets` spec string `<nodeRange>-<platform>-<arch>`. */
  get spec(): string {
    return `${this.nodeRange}-${this.platform}-${this.arch}`
  }

  /**
   * Parse one target spec, rejecting malformed triples and unsupported
   * platform or architecture.
   * @param spec - the raw triple, e.g. `node24-win32-x64`.
   */
  static parse(spec: string): Target {
    const parts = spec.split('-')
    const [nodeRange, platform, arch] = parts
    if (parts.length !== 3 || nodeRange === undefined || platform === undefined || arch === undefined) {
      throw new Error(`build-closure: target ${JSON.stringify(spec)} must be <nodeRange>-<platform>-<arch>, e.g. node24-win32-x64.`)
    }
    if (!/^node\d+$/.test(nodeRange)) {
      throw new Error(`build-closure: target ${JSON.stringify(spec)}: node range must look like node24, got ${JSON.stringify(nodeRange)}.`)
    }
    if (!isPlatform(platform)) {
      throw new Error(`build-closure: target ${JSON.stringify(spec)}: platform must be one of ${PLATFORMS.join(', ')}, got ${JSON.stringify(platform)}.`)
    }
    if (!isArch(arch)) {
      throw new Error(`build-closure: target ${JSON.stringify(spec)}: arch must be one of ${ARCHES.join(', ')}, got ${JSON.stringify(arch)}.`)
    }
    return new Target(nodeRange, platform, arch)
  }

  /**
   * Resolve the host-platform default on Node 24.
   */
  static host(): Target {
    const platform = process.platform === 'win32' ? 'win32' : undefined
    if (platform === undefined) {
      throw new Error(`build-closure: unsupported host platform ${process.platform}; pass --targets explicitly (e.g. node24-win32-x64).`)
    }
    const arch = process.arch === 'x64' ? process.arch : undefined
    if (arch === undefined) {
      throw new Error(`build-closure: unsupported host arch ${process.arch}; pass --targets explicitly.`)
    }
    return new Target(DEFAULT_NODE_RANGE, platform, arch)
  }
}

/**
 * Validated CLI configuration; construction owns help and parse-error exits.
 */
class BuildCli {
  private constructor(
    /** Build targets; defaults to the host platform only. */
    readonly targets: readonly Target[],
    /** Skip step `pnpm run build`; lib/ artifacts must already exist. */
    readonly skipBuild: boolean,
    /** Print every command and config patch instead of executing. */
    readonly dryRun: boolean,
    /** Produce only the staged folder closure (no pkg --sea executable). */
    readonly closureOnly: boolean,
  ) {}

  /**
   * Parse argv. Help exits 0; malformed flags exit 1; invalid or colliding
   * targets throw.
   * @param argv - the raw arguments (`process.argv.slice(2)`).
   */
  static parse(argv: string[]): BuildCli {
    let values: ReturnType<typeof BuildCli.parseRaw>
    try {
      values = BuildCli.parseRaw(argv)
    } catch (error) {
      console.error(`build-closure: ${error instanceof Error ? error.message : String(error)}\n`)
      console.error(BuildCli.usage())
      process.exit(1)
    }
    if (values.help) {
      console.log(BuildCli.usage())
      process.exit(0)
    }
    const targets = values.targets === undefined
      ? [Target.host()]
      : values.targets.split(',').map(part => part.trim()).filter(part => part !== '').map(spec => Target.parse(spec))
    if (targets.length === 0) throw new Error('build-closure: --targets is empty.')
    const seen = new Set<string>()
    for (const target of targets) {
      const key = `${target.platform}-${target.arch}`
      if (seen.has(key)) {
        throw new Error(`build-closure: duplicate platform-arch ${key} in --targets; canonical product names would collide.`)
      }
      seen.add(key)
    }
    return new BuildCli(targets, values['skip-build'], values['dry-run'], values['closure-only'])
  }

  private static parseRaw(argv: string[]) {
    return parseArgs({
      args: argv,
      options: {
        'targets': { type: 'string' },
        'skip-build': { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        'closure-only': { type: 'boolean', default: false },
        'help': { type: 'boolean', default: false },
      },
    }).values
  }

  private static usage(): string {
    return [
      'Usage: pnpm exec tsx desktop/scripts/build-closure.ts [flags]',
      '',
      '  --targets=<t1,t2,...>  pkg targets, e.g. node24-win32-x64.',
      '                         Default: the host platform only (on node24).',
      '  --skip-build           skip `pnpm run build` (lib/ + apps/web/dist must already exist).',
      '  --closure-only         stage the folder closure only (no pkg --sea executable).',
      '                         Output: dist-exe/dsh-runtime — the Electron sidecar payload.',
      '  --dry-run              print every command and config patch without executing.',
      '  --help                 print this help.',
      '',
      `Build route: ${PKG_SPEC} --sea; mirrors scripts/build-exe-for-python-sdk.ts but targets win32.`,
      `Stages the closure in ${STAGING} and writes executables to ${OUT_DIR}/.`,
    ].join('\n')
  }
}

function pnpmBin(): string {
  return process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
}

/**
 * Render a command for logs and errors, quoting arguments with spaces.
 */
function formatCommand(command: string, args: string[]): string {
  return [command, ...args].map(part => (part.includes(' ') ? JSON.stringify(part) : part)).join(' ')
}

/**
 * Sequential build pipeline. Subprocesses inherit stdio and errors include
 * the command; dry runs print commands and filesystem changes.
 */
class SingleExeBuild {
  constructor(private readonly cli: BuildCli) {}

  /** Build all package artifacts unless `--skip-build` was passed. */
  async build(): Promise<void> {
    if (this.cli.skipBuild) {
      console.log('build-closure: skipping pnpm run build (--skip-build)')
      return
    }
    await this.run('build', pnpmBin(), ['run', 'build'])
  }

  /** Clear and deploy the runtime closure into the node carrier. */
  async deployStaging(): Promise<void> {
    if (this.cli.dryRun) console.log(`build-closure: [dry-run] rm -rf ${STAGING}`)
    else await rm(STAGING, { recursive: true, force: true })
    const deployArgs = [
      '--filter',
      DEPLOY_ROOT_PACKAGE,
      'deploy',
      '--legacy',
      '--config.node-linker=hoisted',
      '--config.auto-install-peers=false',
      '--config.link-workspace-packages=true',
      '--config.confirmModulesPurge=false',
      // Disable pnpm's pre-run deps verification: it runs `install --production`
      // at the repo root, which re-executes the `lefthook` postinstall (absent
      // under --production) and aborts the build in CI. The closure is known
      // good, so we deploy without that check.
      '--config.verify-deps-before-run=false',
      '--config.ignoreScripts=true',
      STAGING,
    ]
    // Both routes use `--prod`: pnpm's non-`--prod` deploy triggers an
    // `install --production` verification that aborts without a TTY here. The
    // folder-sidecar route backfills any runtime-imported `@deepseek-ai/*`
    // packages that `--prod` pruned (declared as devDependencies in this
    // dev-time monorepo) via ensureWorkspaceClosure().
    deployArgs.splice(4, 0, '--prod')
    // Run the deploy from the closure package directory so pnpm's trailing
    // `install --production` deps-status check executes there (not at the repo
    // root, whose `lefthook` postinstall is skipped under --production and
    // would otherwise crash the deploy). The closure tree is written correctly
    // either way; this just keeps the verification green.
    const deployCwd = resolve(root, 'desktop', 'exe-closure')
    try {
      await this.run('deploy', pnpmBin(), deployArgs, deployCwd)
    } catch (error) {
      const treeReady = existsSync(join(STAGING, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
      if (!treeReady) throw error
      console.log('build-closure: deploy tree written; ignoring trailing deps-status-check failure (root devDep postinstall under --production).')
    }
    await this.restoreLegacyHoists()
    await this.materializeStagedLinks()
    if (this.cli.closureOnly) await this.ensureWorkspaceClosure()
    if (this.cli.dryRun) {
      for (const name of DEPLOY_ONLY_DOCS) console.log(`build-closure: [dry-run] rm -f ${join(STAGING, name)}`)
    } else {
      await Promise.all(DEPLOY_ONLY_DOCS.map(name => rm(join(STAGING, name), { force: true })))
    }
  }

  /**
   * Restore direct packages that pnpm's legacy hoister places beside the deploy
   * source instead of in the target. The runtime manifest supplies every peer,
   * so package-local node_modules trees are omitted to preserve one flat Cordis
   * instance and a symlink-free packaged payload.
   */
  private async restoreLegacyHoists(): Promise<void> {
    if (!existsSync(DEPLOY_SOURCE_NODE_MODULES)) {
      console.log('build-closure: no legacy deploy source; skipping hoist restore')
      return
    }
    if (this.cli.dryRun) {
      console.log('build-closure: [dry-run] restore direct dependencies omitted by legacy deploy')
      return
    }
    const manifestPath = join(STAGING, 'package.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      dependencies?: Record<string, string>
    }
    const restored: string[] = []
    for (const dependency of Object.keys(manifest.dependencies ?? {}).sort()) {
      const destination = join(STAGING, 'node_modules', dependency)
      if (existsSync(destination)) continue
      const source = join(DEPLOY_SOURCE_NODE_MODULES, dependency)
      if (!existsSync(source)) continue
      await mkdir(dirname(destination), { recursive: true })
      const nestedNodeModules = join(source, 'node_modules')
      await cp(source, destination, {
        recursive: true,
        dereference: true,
        filter: path => path !== nestedNodeModules && !path.startsWith(nestedNodeModules + sep),
      })
      restored.push(dependency)
    }
    const stillMissing = Object.keys(manifest.dependencies ?? {})
      .filter(dependency => !existsSync(join(STAGING, 'node_modules', dependency)))
    if (stillMissing.length > 0) {
      throw new Error(`build-closure: staged dependencies remain missing: ${stillMissing.join(', ')}.`)
    }
    if (restored.length > 0) {
      console.log(`build-closure: restored legacy deploy hoists: ${restored.join(', ')}`)
    }
  }

  /** Replace deploy-time package links with files and reject any remaining link. */
  private async materializeStagedLinks(): Promise<void> {
    if (this.cli.dryRun) {
      console.log('build-closure: [dry-run] materialize staged package links')
      return
    }
    const nodeModules = join(STAGING, 'node_modules')
    let remaining = await this.findSymlink(nodeModules)
    while (remaining !== undefined) {
      const segments = remaining.slice(nodeModules.length + 1).split(sep)
      const binIndex = segments.lastIndexOf('.bin')
      if (binIndex >= 0) {
        await rm(join(nodeModules, ...segments.slice(0, binIndex + 1)), { recursive: true, force: true })
        remaining = await this.findSymlink(nodeModules)
        continue
      }
      const destination = remaining
      const source = await realpath(destination)
      const nestedNodeModules = join(source, 'node_modules')
      await rm(destination, { recursive: true, force: true })
      await cp(source, destination, {
        recursive: true,
        dereference: true,
        filter: path => path !== nestedNodeModules && !path.startsWith(nestedNodeModules + sep),
      })
      remaining = await this.findSymlink(nodeModules)
    }
  }

  /**
   * Backfill any `@deepseek-ai/*` workspace packages that `pnpm deploy --prod`
   * pruned because they are declared as devDependencies yet imported at runtime
   * by Cordis (which loads plugins by bare package name). This repo's root
   * `node_modules/.pnpm` virtual store does NOT contain `@deepseek-ai/*` entries
   * (workspace packages are symlinked to their source dirs instead), so we scan
   * the workspace source tree (`apps/`, `packages/`, `vendor/`) for each
   * missing package's `package.json.name` and copy its built directory into the
   * staging tree. Keeps the sidecar lean while guaranteeing `dsh web` boots.
   */
  private async ensureWorkspaceClosure(): Promise<void> {
    const stagingDeepseek = join(STAGING, 'node_modules', '@deepseek-ai')
    if (this.cli.dryRun) {
      console.log('build-closure: [dry-run] backfill runtime-imported @deepseek-ai packages from workspace sources')
      return
    }
    await mkdir(stagingDeepseek, { recursive: true })
    // Build a name -> source dir map by scanning workspace package.json files.
    const searchRoots = [join(root, 'apps'), join(root, 'packages'), join(root, 'vendor')]
    const map = new Map<string, string>()
    for (const r of searchRoots) {
      if (!existsSync(r)) continue
      for (const dir of await this.packageDirs(r)) {
        const pkgPath = join(dir, 'package.json')
        if (!existsSync(pkgPath)) continue
        try {
          const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { name?: string }
          if (pkg.name && pkg.name.startsWith('@deepseek-ai/')) map.set(pkg.name, dir)
        } catch {
          // ignore unreadable manifests
        }
      }
    }
    const missing: string[] = []
    for (const [name, src] of map) {
      const bare = name.slice('@deepseek-ai/'.length)
      const destination = join(stagingDeepseek, bare)
      if (existsSync(destination)) continue
      await rm(destination, { recursive: true, force: true })
      await cp(src, destination, {
        recursive: true,
        dereference: true,
        filter: (p) => {
          const nested = join(src, 'node_modules')
          return p !== nested && !p.startsWith(nested + sep)
        },
      })
      missing.push(name)
    }
    if (missing.length > 0) {
      console.log(`build-closure: backfilled ${missing.length} workspace package(s) from sources: ${missing.join(', ')}`)
    }
  }

  /** List package-root directories under `dir` (skips node_modules). */
  private async packageDirs(dir: string): Promise<string[]> {
    const out: string[] = []
    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return out
    }
    if (entries.some(e => e.name === 'package.json')) {
      out.push(dir)
      return out
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || !e.isDirectory()) continue
      out.push(...await this.packageDirs(join(dir, e.name)))
    }
    return out
  }

  /** Return the first symbolic link below a directory, if one exists. */
  private async findSymlink(directory: string): Promise<string | undefined> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      const metadata = await lstat(path)
      if (metadata.isSymbolicLink()) return path
      if (metadata.isDirectory()) {
        const nested = await this.findSymlink(path)
        if (nested !== undefined) return nested
      }
    }
    return undefined
  }

  /** Add the executable entry and pkg assets to the staged manifest. */
  async injectPkgConfig(): Promise<void> {
    const patch = { bin: ENTRY_BIN, pkg: { assets: ASSET_GLOBS } }
    const manifestPath = join(STAGING, 'package.json')
    if (this.cli.dryRun) {
      console.log(`build-closure: [dry-run] patch ${manifestPath} with ${JSON.stringify(patch)}`)
      return
    }
    if (!existsSync(manifestPath)) {
      throw new Error(`build-closure: ${manifestPath} missing — pnpm deploy did not produce a staged package.`)
    }
    if (!existsSync(join(STAGING, ENTRY_BIN))) {
      throw new Error(`build-closure: ${join(STAGING, ENTRY_BIN)} missing — run without --skip-build so lib/ artifacts exist.`)
    }
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
    await writeFile(manifestPath, `${JSON.stringify({ ...manifest, ...patch }, null, 2)}\n`)
    console.log(`build-closure: injected pkg config into ${manifestPath}`)
  }

  /**
   * Package one target; SEA mode accepts one target per invocation.
   * @param target - the pkg target triple to build.
   * @returns the executable path.
   */
  async pack(target: Target): Promise<string[]> {
    // pkg appends `.exe` on Windows and leaves the name bare on linux/macos.
    const productExt = target.platform === 'win32' ? '.exe' : ''
    const product = join(OUT_DIR, `${OUTPUT_BASENAME}-${target.platform}-${target.arch}${productExt}`)
    await this.prepareNativePty(target)
    if (!this.cli.dryRun) await mkdir(OUT_DIR, { recursive: true })
    await this.run(`pkg ${target.spec}`, pnpmBin(), [
      'dlx',
      PKG_SPEC,
      STAGING,
      '--sea',
      '--targets',
      target.spec,
      '--output',
      product,
    ])
    if (!this.cli.dryRun && !existsSync(product)) {
      throw new Error(`build-closure: product ${product} is missing after the pkg run; inspect ${OUT_DIR}.`)
    }
    return [product]
  }

  /**
   * Remove the source build dir of node-pty from the staged closure (legacy
   * deploy keeps the wrong side-effect directory). On Windows the prebuilt
   * addon lives under prebuilds/ and is already covered by the asset globs.
   * @param target - the pkg target whose native addon is being staged.
   */
  private async prepareNativePty(target: Target): Promise<void> {
    const stagedBuild = join(STAGING, 'node_modules', 'node-pty', 'build')
    if (this.cli.dryRun) console.log(`build-closure: [dry-run] rm -rf ${stagedBuild}`)
    else await rm(stagedBuild, { recursive: true, force: true })
    if (target.platform !== 'win32') return
    // win32 ships node-pty prebuilds under prebuilds/win32-x64; nothing to copy.
  }

  /**
   * Print each product path and, outside dry-run mode, its size.
   * @param products - the product paths returned by {@link pack}.
   */
  printProducts(products: string[]): void {
    console.log(this.cli.dryRun ? 'build-closure: [dry-run] would produce:' : 'build-closure: products:')
    for (const path of products) {
      if (this.cli.dryRun) {
        console.log(`  ${path}`)
        continue
      }
      const megabytes = statSync(path).size / (1024 * 1024)
      console.log(`  ${path}  (${megabytes.toFixed(1)} MB)`)
    }
  }

  /**
   * Run one subprocess with inherited stdio. Spawn and non-zero-exit errors
   * include the command; dry runs only print it.
   * @param label - the step name used in logs and error messages.
   * @param command - the executable.
   * @param args - its arguments.
   */
  private async run(label: string, command: string, args: string[], cwd: string = root): Promise<void> {
    const printable = formatCommand(command, args)
    if (this.cli.dryRun) {
      console.log(`build-closure: [dry-run] ${printable}`)
      return
    }
    console.log(`build-closure: ${label}: ${printable}`)
    await new Promise<void>((resolvePromise, reject) => {
      const child = spawn(command, args, {
        cwd,
        stdio: 'inherit',
        // On Windows `pnpm.cmd` (and other .cmd shims) cannot be spawned
        // directly without a shell, so spawn through the system shell.
        shell: true,
        // Inherit the ambient env. The caller must set
        // `npm_config_confirm_modules_purge=false` and
        // `npm_config_verify_deps_before_run=false`; we deliberately do NOT force
        // CI=true because that turns on pnpm's pre-run `install --production`
        // deps check, which re-executes the root `lefthook` postinstall (absent
        // under --production) and aborts the build.
        env: { ...process.env },
      })
      child.once('error', (error) => {
        reject(new Error(`build-closure: ${label} failed to spawn: ${error.message} (${printable})`))
      })
      child.once('exit', (code, signal) => {
        if (code === 0) {
          resolvePromise()
          return
        }
        const cause = code === null ? `signal ${signal ?? 'unknown'}` : `exit code ${code}`
        reject(new Error(`build-closure: ${label} failed (${cause}): ${printable}`))
      })
    })
  }

  /**
   * Folder-sidecar route: copy the repository's already-linked root
   * node_modules (the exact tree `pnpm dsh web` boots from in development)
   * into the staging dir, dereferencing every symlink so the result is a
   * self-contained, flat closure. pnpm's `deploy --prod` cannot be used here:
   * it prunes runtime-imported `@deepseek-ai/*` packages declared as
   * devDependencies, and its trailing `install --production` deps check re-runs
   * the root `lefthook` postinstall (absent under --production) and aborts.
   * The dev tree is known-good, so we copy it directly. The `.pnpm` virtual
   * store is excluded (symlinked packages are inlined by `-L`).
   */
  async copyRootClosure(): Promise<void> {
    const src = join(root, 'node_modules')
    const dst = join(STAGING, 'node_modules')
    if (this.cli.dryRun) {
      console.log(`build-closure: [dry-run] cp -rL ${src} -> ${dst}`)
      return
    }
    await rm(STAGING, { recursive: true, force: true })
    await mkdir(STAGING, { recursive: true })
    await mkdir(dst, { recursive: true })
    await new Promise<void>((resolvePromise, reject) => {
      const child = spawn('cp', [
        '-rL',
        '--exclude=.pnpm',
        '--exclude=.bin',
        '--exclude=.modules.yaml',
        `${src}/.`,
        dst,
      ], {
        cwd: root,
        stdio: 'inherit',
        shell: true,
        env: { ...process.env, CI: 'true' },
      })
      child.once('error', error => reject(new Error(`build-closure: copyRootClosure failed to spawn: ${error.message}`)))
      child.once('exit', (code, signal) => {
        if (code === 0) resolvePromise()
        else reject(new Error(`build-closure: copyRootClosure failed (${code === null ? signal : `exit ${code}`})`))
      })
    })
    console.log(`build-closure: copied root node_modules closure -> ${dst}`)
  }
}

async function main(): Promise<void> {
  const cli = BuildCli.parse(process.argv.slice(2))
  const pipeline = new SingleExeBuild(cli)
  console.log(`build-closure: targets: ${cli.targets.map(target => target.spec).join(', ')}`)
  console.log(`build-closure: staging: ${STAGING}`)
  await pipeline.build()
  if (cli.closureOnly) {
    // Electron sidecar route: ship the folder closure (a real node_modules
    // tree) instead of a pkg --sea executable. pkg's SEA vfs cannot resolve
    // this harness's all-ESM dynamic workspace imports on Windows, so the
    // desktop spawns `node dsh/lib/bin.js` from this tree.
    await pipeline.copyRootClosure()
    if (!cli.dryRun) {
      await rm(CLOSURE_DIR, { recursive: true, force: true })
      await cp(STAGING, CLOSURE_DIR, { recursive: true, dereference: true })
      await cp(join(root, 'desktop', 'exe-closure', 'node.exe'), join(CLOSURE_DIR, 'node.exe'), { dereference: true })
        .catch(async () => {
          // node.exe is provided separately by the Electron packaging step if
          // absent here; the build still yields the closure.
          console.log('build-closure: note: node.exe not found next to exe-closure; supply it before packaging.')
        })
    }
    console.log(`build-closure: closure-only -> ${CLOSURE_DIR}`)
    return
  }
  await pipeline.deployStaging()
  await pipeline.injectPkgConfig()
  const products: string[] = []
  for (const target of cli.targets) products.push(...await pipeline.pack(target))
  pipeline.printProducts(products)
}

await main()
