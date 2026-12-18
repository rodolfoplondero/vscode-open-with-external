import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { runOpenExternal, Choice, FileTarget, Host, PickerSession } from './command';
import type { App } from './windows';
import { WindowsBridge } from './windows';
import { defaultPreloadExtensions, normalizeExtensions, Preloader } from './preload';
import { scanWorkspace } from './workspace';

const LAST_USED_KEY = 'openWithExternal.lastUsedByExtension';

interface AppItem extends vscode.QuickPickItem { choice?: Choice }

function buildItems(apps: App[], lastUsedId?: string): AppItem[] {
  const normalizedLastUsed = lastUsedId?.toLowerCase();
  const ordered = normalizedLastUsed
    ? [...apps].sort((a, b) =>
      Number(b.id.toLowerCase() === normalizedLastUsed) - Number(a.id.toLowerCase() === normalizedLastUsed))
    : apps;
  const nameCounts = new Map<string, number>();
  for (const app of ordered) {
    const name = app.name.toLocaleLowerCase();
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const items: AppItem[] = ordered.map(app => {
    const isRecent = normalizedLastUsed !== undefined && app.id.toLowerCase() === normalizedLastUsed;
    const isDuplicate = nameCounts.get(app.name.toLocaleLowerCase())! > 1;
    const description = isRecent && isDuplicate
      ? `Recently used · ${app.id}`
      : isRecent
        ? 'Recently used'
        : isDuplicate
          ? app.id
          : undefined;
    return {
      label: app.name,
      description,
      choice: { kind: 'app', app }
    };
  });
  if (ordered.length > 0) {
    items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
  }
  items.push({ label: 'Choose Another Application in Windows…', alwaysShow: true, choice: { kind: 'native' } });
  return items;
}

export function activate(context: vscode.ExtensionContext): void {
  const bridge = new WindowsBridge(context.extensionPath, undefined, () =>
    vscode.workspace.getConfiguration('openWithExternal').get<number>('cacheDurationMinutes', 5));
  const preloader = new Preloader(scanWorkspace, bridge);
  const isWorkspaceTrusted = () => vscode.workspace.isTrusted !== false;
  const restartPreloading = () => {
    const config = vscode.workspace.getConfiguration('openWithExternal');
    const enabled = process.platform === 'win32' && isWorkspaceTrusted() && config.get<boolean>('preloadEnabled', true)
      && config.get<number>('cacheDurationMinutes', 5) > 0
      && vscode.workspace.workspaceFolders?.some(folder => folder.uri.scheme === 'file');
    preloader.restart(enabled ? config.get<string[]>('preloadExtensions', defaultPreloadExtensions) : []);
  };
  context.subscriptions.push({ dispose: () => bridge.dispose?.() }, preloader, vscode.workspace.onDidChangeWorkspaceFolders(restartPreloading));
  const trustSubscription = vscode.workspace.onDidGrantWorkspaceTrust?.(restartPreloading);
  if (trustSubscription) context.subscriptions.push(trustSubscription);
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('openWithExternal.cacheDurationMinutes')) bridge.clearCache();
    if (['openWithExternal', 'files.exclude', 'search.exclude'].some(key => event.affectsConfiguration(key))) restartPreloading();
  }));
  const warmingEnabled = () => {
    const config = vscode.workspace.getConfiguration('openWithExternal');
    return process.platform === 'win32' && isWorkspaceTrusted() && config.get<boolean>('preloadEnabled', true)
      && config.get<number>('cacheDurationMinutes', 5) > 0;
  };
  const activeTabUri = (): vscode.Uri | undefined =>
    (vscode.window.tabGroups?.activeTabGroup?.activeTab?.input as { uri?: vscode.Uri } | undefined)?.uri;
  // Query the active tab's format ahead of time (configured formats only) so the picker usually finds a fresh list.
  const warmActiveTab = () => {
    if (!warmingEnabled()) return;
    const uri = activeTabUri();
    if (uri?.scheme !== 'file' || bridge.getCached(uri.fsPath)) return;
    const configured = normalizeExtensions(vscode.workspace.getConfiguration('openWithExternal')
      .get<string[]>('preloadExtensions', defaultPreloadExtensions));
    if (!configured.includes(path.win32.extname(uri.fsPath).toLowerCase())) return;
    bridge.list(uri.fsPath).catch(() => { /* Warming is best effort and never shows an error. */ });
  };
  let warmTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleWarming = () => {
    clearTimeout(warmTimer);
    warmTimer = setTimeout(warmActiveTab, 300);
  };
  const tabSubscription = vscode.window.tabGroups?.onDidChangeTabs(scheduleWarming);
  context.subscriptions.push({ dispose: () => { clearTimeout(warmTimer); tabSubscription?.dispose(); } });
  const getLastUsed = (filePath: string): string | undefined => {
    const ext = path.win32.extname(filePath).toLowerCase();
    if (!ext) return undefined;
    const map = context.globalState?.get<Record<string, string>>(LAST_USED_KEY);
    return map?.[ext];
  };
  const rememberLastUsed = (filePath: string, appId: string) => {
    const ext = path.win32.extname(filePath).toLowerCase();
    if (!ext || !context.globalState) return;
    const current = context.globalState.get<Record<string, string>>(LAST_USED_KEY) ?? {};
    if (current[ext]?.toLowerCase() === appId.toLowerCase()) return;
    void context.globalState.update(LAST_USED_KEY, { ...current, [ext]: appId });
  };
  const host: Host = {
    platform: process.platform,
    activeFile: () => vscode.window.activeTextEditor?.document.uri ?? activeTabUri(),
    isFile: async filePath => (await fs.stat(filePath)).isFile(),
    prepareFile: async target => {
      const doc = vscode.workspace.textDocuments.find(document =>
        document.uri.scheme === target.scheme && document.uri.fsPath === target.fsPath);
      if (!doc?.isDirty) return true;
      const save = 'Save and Open';
      const disk = 'Open Saved Version';
      const choice = await vscode.window.showWarningMessage(
        'This file has unsaved changes. The external application will open the version on disk.',
        { modal: true }, save, disk);
      if (choice === save) {
        const saved = await doc.save();
        if (!saved) await vscode.window.showErrorMessage('The file was not saved. Opening was cancelled.');
        return saved;
      }
      return choice === disk;
    },
    openPicker: (filePath, initialApps, busy, onRefresh) => {
      const picker = vscode.window.createQuickPick<AppItem>();
      picker.title = `Open ${path.win32.basename(filePath)} With…`;
      picker.placeholder = 'Search for and select an application';
      picker.matchOnDescription = false;
      picker.matchOnDetail = false;
      picker.ignoreFocusOut = false;
      picker.busy = busy;
      const refreshButton: vscode.QuickInputButton = {
        iconPath: typeof vscode.ThemeIcon === 'function' ? new vscode.ThemeIcon('refresh') : (undefined as unknown as vscode.ThemeIcon),
        tooltip: 'Refresh Applications'
      };
      picker.buttons = [refreshButton];
      const lastUsedId = getLastUsed(filePath);
      const render = (apps: App[]) => {
        const identity = (item?: AppItem) => item?.choice?.kind === 'app' ? item.choice.app.id : item?.choice?.kind;
        const activeId = identity(picker.activeItems[0]);
        const items = buildItems(apps, lastUsedId);
        picker.items = items;
        const active = activeId === undefined ? undefined : items.find(item => identity(item) === activeId);
        if (active) picker.activeItems = [active];
      };
      render(initialApps);
      const result = new Promise<Choice | undefined>(resolve => {
        picker.onDidTriggerButton?.(button => {
          if (button === refreshButton) onRefresh();
        });
        picker.onDidAccept(() => {
          const choice = (picker.selectedItems[0] ?? picker.activeItems[0])?.choice;
          if (!choice) return;
          // While the list loads, typing filters down to the Windows option; Enter must not launch it by accident.
          if (choice.kind === 'native' && picker.busy && picker.value.trim() !== '') return;
          resolve(choice);
          picker.hide();
        });
        picker.onDidHide(() => { resolve(undefined); picker.dispose(); });
      });
      picker.show();
      const session: PickerSession = {
        result,
        setApps: render,
        setBusy: value => { picker.busy = value; },
        hide: () => picker.hide()
      };
      return session;
    },
    offerNative: async message => {
      const action = 'Open With Windows…';
      return await vscode.window.showWarningMessage(message, action) === action;
    },
    error: async message => { await vscode.window.showErrorMessage(message); },
    onOpened: (filePath, app) => { rememberLastUsed(filePath, app.id); }
  };
  let running = false;
  context.subscriptions.push(vscode.commands.registerCommand('openWithExternal.open', async (uri?: vscode.Uri) => {
    if (running) {
      await vscode.window.showInformationMessage(
        'An Open With operation is already in progress. Finish or dismiss the application picker or Windows dialog, or cancel the application query.');
      return;
    }
    running = true;
    try {
      await preloader.pause();
      await runOpenExternal(host, bridge, uri as FileTarget | undefined);
    } finally { running = false; preloader.resume(); }
  }));
  restartPreloading();
}
