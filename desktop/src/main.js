'use strict'

/**
 * Yuuki-Code desktop shell — main process.
 *
 * Architecture (see DESKTOP_CONVERSION_NOTES.md):
 *   This process does NOT re-implement any harness logic. It spawns the
 *   existing `dsh web` service as a *sidecar* child process, waits until the
 *   service is listening on loopback, then shows it in a secure BrowserWindow.
 *   The web app is served entirely by the unmodified harness HTTP server; the
 *   desktop layer only provides the window, lifecycle, and auto-update.
 *
 * Two sidecar modes:
 *   - Packaged (app.isPackaged): spawn the bundled *folder* sidecar from
 *     process.resourcesPath/dsh-runtime — a self-contained, symlink-free
 *     node_modules tree (built by scripts/build-exe-for-cli.ts --closure-only,
 *     which deploys the workspace closure and backfills runtime-imported
 *     @deepseek-ai/* packages) plus a bundled node.exe. We launch
 *     `node.exe node_modules/@deepseek-ai/dsh/lib/bin.js web --port <p>`.
 *   - Dev: spawn the repo's `dsh` CLI through the local Node + tsx so the shell
 *     can be exercised without producing the closure first.
 */

const { app, BrowserWindow, dialog, ipcMain } = require('electron')
const { spawn } = require('node:child_process')
const net = require('node:net')
const path = require('node:path')
const fs = require('node:fs')

// Boot diagnostics: write key lifecycle events to a file so failures are
// observable even when the GUI has no console (e.g. headless/silent launch).
const os = require('node:os')
const BOOT_LOG = path.join(os.tmpdir(), 'yuuki-boot.log')
const blog = (m) => {
  try { fs.appendFileSync(BOOT_LOG, `[${new Date().toISOString()}] ${m}\n`) } catch {}
}
blog(`main.js loaded; isPackaged=${app.isPackaged}; resourcesPath=${process.resourcesPath}`)

const REPO_ROOT = path.resolve(__dirname, '..', '..')
// Allow forcing the packaged code path (and a custom runtime dir) for testing
// without rebuilding the NSIS package. YUUKI_FORCE_PACKAGED=1 makes the shell
// behave as if it were packaged; YUUKI_RUNTIME_DIR overrides the sidecar root.
const isPackaged = process.env.YUUKI_FORCE_PACKAGED === '1' || app.isPackaged

// --- single instance -------------------------------------------------------
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  blog('single-instance lock NOT acquired -> quitting')
  app.quit()
  process.exit(0)
}
blog('single-instance lock acquired')

let mainWindow = null
let sidecar = null
let sidecarUrl = null

/** Pick a free TCP port on loopback for the sidecar to bind. */
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

/** Poll the sidecar port until it accepts a TCP connection. */
function waitForPort(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = net.connect(port, '127.0.0.1')
      sock.setTimeout(800)
      sock.once('connect', () => { sock.destroy(); resolve() })
      sock.once('timeout', () => { sock.destroy(); retry() })
      sock.once('error', () => { sock.destroy(); retry() })
    }
    const retry = () => {
      if (Date.now() > deadline) {
        reject(new Error(`sidecar did not start listening on 127.0.0.1:${port} within ${timeoutMs}ms`))
        return
      }
      setTimeout(tryOnce, 300)
    }
    tryOnce()
  })
}

/** Build the sidecar spawn argv + env. */
function buildSidecar(port) {
  const dshHome = path.join(app.getPath('userData'), 'dsh-home')
  fs.mkdirSync(dshHome, { recursive: true })
  const env = { ...process.env, DSH_HOME: dshHome }

  if (isPackaged) {
    // Folder sidecar: a self-contained node_modules closure + bundled node.exe.
    const runtimeDir = process.env.YUUKI_RUNTIME_DIR || path.join(process.resourcesPath, 'dsh-runtime')
    const nodeExe = path.join(runtimeDir, 'node.exe')
    const bin = path.join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    // Bind loopback only; the desktop window is the sole client.
    return {
      command: nodeExe,
      args: [bin, 'web', '--host', '127.0.0.1', '--port', String(port)],
      options: { env },
    }
  }
  // Dev: run the repo CLI through the local Node + tsx.
  const node = process.execPath // electron's node; tsx is resolved from the repo's node_modules
  const bin = path.join(REPO_ROOT, 'apps', 'cli', 'src', 'bin.ts')
  return {
    command: node,
    args: ['--import', 'tsx/esm', bin, 'web', '--port', String(port)],
    options: { cwd: REPO_ROOT, env },
  }
}

function startSidecar(port) {
  const { command, args, options } = buildSidecar(port)
  console.log(`[yuuki-code] spawning sidecar: ${command} ${args.join(' ')}`)
  sidecar = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })

  sidecar.stdout?.on('data', (d) => process.stdout.write(`[dsh] ${d}`))
  sidecar.stderr?.on('data', (d) => process.stderr.write(`[dsh:err] ${d}`))
  sidecar.on('exit', (code, signal) => {
    console.log(`[yuuki-code] sidecar exited (code=${code}, signal=${signal})`)
    sidecar = null
    if (mainWindow && !mainWindow.isDestroyed()) {
      dialog.showErrorBox(
        'Yuuki-Code 服务已停止',
        `后端服务意外退出（code=${code ?? signal}）。请重启应用。`,
      )
    }
  })
  sidecar.on('error', (err) => {
    console.error('[yuuki-code] failed to spawn sidecar:', err)
    if (mainWindow && !mainWindow.isDestroyed()) {
      dialog.showErrorBox('无法启动后端服务', String(err))
    }
  })
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: 'Yuuki-Code',
    icon: path.join(__dirname, '..', 'assets', 'icon.ico'),
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  })

  // Only allow navigation to our own loopback service.
  const allow = (url) => url.startsWith(sidecarUrl)
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!allow(url)) { e.preventDefault() }
  })
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (allow(url)) return { action: 'allow' }
    return { action: 'deny' }
  })

  mainWindow.loadURL(sidecarUrl)
  mainWindow.once('ready-to-show', () => mainWindow.show())
  mainWindow.on('closed', () => { mainWindow = null })
}

async function bootstrap() {
  blog('bootstrap: start')
  const port = await getFreePort()
  blog(`bootstrap: got free port ${port}`)
  startSidecar(port)
  blog('bootstrap: sidecar spawned, waiting for port')
  await waitForPort(port)
  sidecarUrl = `http://127.0.0.1:${port}`
  blog(`bootstrap: sidecar ready at ${sidecarUrl}`)
  createWindow()
  blog('bootstrap: window created')
  if (isPackaged) setupAutoUpdater()
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  }
})

app.whenReady().then(bootstrap).catch((err) => {
  blog(`bootstrap FAILED: ${err && err.stack ? err.stack : String(err)}`)
  console.error('[yuuki-code] bootstrap failed:', err)
  dialog.showErrorBox('启动失败', String(err))
  app.quit()
})

app.on('window-all-closed', () => {
  if (sidecar) { sidecar.kill('SIGTERM'); sidecar = null }
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  if (sidecar) { sidecar.kill('SIGTERM'); sidecar = null }
})

// --- auto-update (packaged only) -------------------------------------------
function setupAutoUpdater() {
  // Lazy require so dev runs never touch electron-updater.
  const { autoUpdater } = require('electron-updater')
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false

  autoUpdater.on('update-available', (info) => {
    console.log(`[yuuki-code] update available: ${info.version}`)
    dialog
      .showMessageBox({
        type: 'info',
        title: '发现新版本',
        message: `检测到新版本 ${info.version}（当前 ${app.getVersion()}）。是否现在下载并安装？`,
        buttons: ['立即更新', '稍后'],
        defaultId: 0,
        cancelId: 1,
      })
      .then(({ response }) => {
        if (response === 0) {
          autoUpdater.downloadUpdate()
        }
      })
  })

  autoUpdater.on('update-not-available', () => {
    console.log('[yuuki-code] no update available')
  })

  autoUpdater.on('download-progress', (p) => {
    console.log(`[yuuki-code] download ${Math.floor(p.percent ?? 0)}%`)
  })

  autoUpdater.on('update-downloaded', () => {
    dialog
      .showMessageBox({
        type: 'info',
        title: '更新已下载',
        message: '新版本已下载完成，重启应用即可安装。',
        buttons: ['现在重启', '稍后重启'],
        defaultId: 0,
        cancelId: 1,
      })
      .then(({ response }) => {
        if (response === 0) autoUpdater.quitAndInstall()
      })
  })

  autoUpdater.on('error', (err) => {
    console.error('[yuuki-code] updater error:', err)
  })

  autoUpdater.checkForUpdates().catch((err) => {
    console.error('[yuuki-code] checkForUpdates failed:', err)
  })
}

// Optional manual trigger from the renderer.
ipcMain.handle('yuuki-code:check-update', () => {
  if (!isPackaged) return { skipped: true }
  const { autoUpdater } = require('electron-updater')
  return autoUpdater.checkForUpdates().then(() => ({ ok: true })).catch((e) => ({ error: String(e) }))
})
