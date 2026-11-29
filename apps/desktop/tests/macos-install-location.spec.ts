import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { en } from '../src/locale.ts'
import { promptMacOSInstallReplacement, resolveMacOSInstallLocation } from '../src/manual-install-mac-updater.ts'

const fixture = await vi.hoisted(async () => {
  const paths = new Map<string, string>()
  const app = {
    getPath: vi.fn((name: string): string => {
      const value = paths.get(name)
      if (value === undefined) throw new Error(`no ${name} path is configured in this fixture`)
      return value
    }),
  }
  const dialog = { showMessageBox: vi.fn<() => Promise<{ response: number }>>(async () => ({ response: 1 })) }
  const shell = { openPath: vi.fn(async () => '') }
  return { app, dialog, shell, paths }
})

vi.mock('electron', () => ({ app: fixture.app, dialog: fixture.dialog, shell: fixture.shell }))
// The updater base class is never instantiated here; the stand-in keeps the module import cheap.
vi.mock('electron-updater', () => ({ MacUpdater: vi.fn(), default: { autoUpdater: {} } }))

const roots: Array<string> = []

afterEach(async () => {
  vi.clearAllMocks()
  fixture.paths.clear()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('macOS install location resolution', () => {
  it('marks bundles under the system and per-user Applications folders as installed', () => {
    expect(resolveMacOSInstallLocation('/Applications/Yootun-Agent.app/Contents/MacOS/yootun-agent', '/Users/dev'))
      .toEqual({ appPath: '/Applications/Yootun-Agent.app', installed: true })
    expect(resolveMacOSInstallLocation('/Users/dev/Applications/Yootun-Agent.app/Contents/MacOS/yootun-agent', '/Users/dev'))
      .toEqual({ appPath: '/Users/dev/Applications/Yootun-Agent.app', installed: true })
  })

  it('marks downloads, App Translocation, and dmg volume copies as not installed', () => {
    expect(resolveMacOSInstallLocation('/Users/dev/Downloads/Yootun-Agent-1.2.3/Yootun-Agent.app/Contents/MacOS/yootun-agent', '/Users/dev'))
      .toEqual({ appPath: '/Users/dev/Downloads/Yootun-Agent-1.2.3/Yootun-Agent.app', installed: false })
    expect(resolveMacOSInstallLocation('/private/var/folders/xx/T/AppTranslocation/d/Yootun-Agent.app/Contents/MacOS/yootun-agent', '/Users/dev'))
      .toEqual({ appPath: '/private/var/folders/xx/T/AppTranslocation/d/Yootun-Agent.app', installed: false })
    expect(resolveMacOSInstallLocation('/Volumes/Yootun-Agent/Yootun-Agent.app/Contents/MacOS/yootun-agent', '/Users/dev'))
      .toEqual({ appPath: '/Volumes/Yootun-Agent/Yootun-Agent.app', installed: false })
  })

  it('reports undefined for paths outside a .app bundle', () => {
    expect(resolveMacOSInstallLocation('/usr/local/bin/node', '/Users/dev')).toBeUndefined()
    expect(resolveMacOSInstallLocation('/Users/dev', '/Users/dev')).toBeUndefined()
  })

  it('does not count look-alike folders as installed locations', () => {
    expect(resolveMacOSInstallLocation('/ApplicationsFoo/X.app/Contents/MacOS/x', '/Users/dev')?.installed).toBe(false)
    expect(resolveMacOSInstallLocation('/Users/dev/ApplicationsExtra/X.app/Contents/MacOS/x', '/Users/dev')?.installed).toBe(false)
  })
})

describe('macOS install replacement prompt', () => {
  /** Create a private Applications folder that optionally holds one installed same-named bundle. */
  async function applicationsFixture(installed: boolean): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'macos-install-location-'))
    roots.push(root)
    const applications = join(root, 'Applications')
    await mkdir(applications)
    await mkdir(join(applications, installed ? 'Yootun-Agent.app' : 'Other-App.app'))
    fixture.paths.set('home', '/Users/dev')
    fixture.paths.set('exe', '/Users/dev/Downloads/Yootun-Agent-1.2.3/Yootun-Agent.app/Contents/MacOS/yootun-agent')
    return applications
  }

  it('shows the dialog for a downloads copy with an installed bundle and opens the folder on confirm', async () => {
    const applications = await applicationsFixture(true)
    fixture.dialog.showMessageBox.mockResolvedValueOnce({ response: 0 })
    await promptMacOSInstallReplacement(en, applications)
    expect(fixture.dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith({
      type: 'info', title: en.updateTitle,
      message: en.updateNotInstalledMessage,
      detail: 'To finish the update, drag Yootun-Agent.app into the Applications folder to replace the old version, then open it from Applications. Double-clicking the downloaded bundle only runs the new version; it does not replace the installed one.',
      buttons: [en.updateOpenApplicationsFolder, en.updateLater],
      defaultId: 0, cancelId: 1,
    })
    expect(fixture.shell.openPath).toHaveBeenCalledExactlyOnceWith(applications)
  })

  it('skips the dialog when the app runs from an installed location', async () => {
    const applications = await applicationsFixture(true)
    fixture.paths.set('exe', '/Applications/Yootun-Agent.app/Contents/MacOS/yootun-agent')
    await promptMacOSInstallReplacement(en, applications)
    expect(fixture.dialog.showMessageBox).not.toHaveBeenCalled()
    expect(fixture.shell.openPath).not.toHaveBeenCalled()
  })

  it('skips the dialog outside a .app bundle and when no installed bundle matches by name', async () => {
    const applications = await applicationsFixture(false)
    fixture.paths.set('exe', '/usr/local/bin/node')
    await promptMacOSInstallReplacement(en, applications)
    expect(fixture.dialog.showMessageBox).not.toHaveBeenCalled()
    fixture.paths.set('exe', '/Users/dev/Downloads/Yootun-Agent-1.2.3/Yootun-Agent.app/Contents/MacOS/yootun-agent')
    await promptMacOSInstallReplacement(en, applications)
    expect(fixture.dialog.showMessageBox).not.toHaveBeenCalled()
    expect(fixture.shell.openPath).not.toHaveBeenCalled()
  })

  it('does not open the folder when the user defers the replacement', async () => {
    const applications = await applicationsFixture(true)
    fixture.dialog.showMessageBox.mockResolvedValueOnce({ response: 1 })
    await promptMacOSInstallReplacement(en, applications)
    expect(fixture.dialog.showMessageBox).toHaveBeenCalledOnce()
    expect(fixture.shell.openPath).not.toHaveBeenCalled()
  })

  it('warns with the folder path when opening fails and still resolves', async () => {
    const applications = await applicationsFixture(true)
    const warnings: Array<string> = []
    const warn = vi.spyOn(console, 'warn').mockImplementation((message: unknown) => { warnings.push(String(message)) })
    fixture.shell.openPath.mockResolvedValueOnce('folder is locked')
    fixture.dialog.showMessageBox.mockResolvedValueOnce({ response: 0 })
    await expect(promptMacOSInstallReplacement(en, applications)).resolves.toBeUndefined()
    expect(warnings.some(message => message.includes(applications) && message.includes('could not open the Applications folder'))).toBe(true)
    warn.mockRestore()
  })
})
