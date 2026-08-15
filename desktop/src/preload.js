'use strict'

/**
 * Yuuki-Code desktop — preload.
 *
 * Intentionally minimal: the desktop layer adds no product features. The only
 * bridge exposed is a manual "check for update" trigger, kept behind
 * contextIsolation with no Node primitives leaked to the page.
 */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('yuukiCode', {
  checkForUpdate: () => ipcRenderer.invoke('yuuki-code:check-update'),
})
