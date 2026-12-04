import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface DirectoryEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export interface DirectoryListing {
  currentPath: string;
  parentPath: string | null;
  roots: string[];
  quickPaths: Array<{ label: string; path: string }>;
  entries: DirectoryEntry[];
  requestedExists: boolean;
  truncated: boolean;
}

export interface PickDirectoryResult {
  cancelled: boolean;
  path: string | null;
}

const WIN_SKIP_DIRS = new Set([
  '$recycle.bin',
  'system volume information',
  'recovery',
  'config.msi',
]);

const MAX_LIST_ENTRIES = 200;

let pickerInFlight = false;

async function isDirectory(target: string): Promise<boolean> {
  try {
    const st = await fs.stat(target);
    return st.isDirectory();
  } catch {
    return false;
  }
}

async function resolveNearestDirectory(
  targetPath: string | undefined,
  fallbackRoot: string
): Promise<{ dir: string; requestedExists: boolean }> {
  const fallbackResolved = path.resolve(fallbackRoot || os.homedir());
  const raw = (targetPath ?? '').trim();
  const initial = raw ? path.resolve(raw) : fallbackResolved;

  if (await isDirectory(initial)) {
    return { dir: initial, requestedExists: true };
  }

  let cursor = initial;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
    if (await isDirectory(cursor)) {
      return { dir: cursor, requestedExists: false };
    }
  }

  if (await isDirectory(fallbackResolved)) {
    return { dir: fallbackResolved, requestedExists: false };
  }

  return { dir: os.homedir(), requestedExists: false };
}

async function getFilesystemRoots(): Promise<string[]> {
  if (process.platform !== 'win32') {
    return ['/'];
  }
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  const checks = await Promise.all(
    letters.map(async (letter) => {
      const root = `${letter}:\\`;
      try {
        await fs.access(root);
        return root;
      } catch {
        return null;
      }
    })
  );
  const found = checks.filter((r): r is string => r !== null);
  return found.length > 0 ? found : ['C:\\'];
}

function isRootPath(target: string): boolean {
  const resolved = path.resolve(target);
  return path.dirname(resolved) === resolved;
}

async function buildQuickPaths(defaultRoot: string): Promise<Array<{ label: string; path: string }>> {
  const home = os.homedir();
  const desktop = path.join(home, 'Desktop');
  const workspace = path.resolve(defaultRoot || home);
  const siblingParent = path.dirname(workspace);

  const candidates: Array<{ label: string; path: string }> = [
    { label: '主目录', path: home },
    { label: '桌面', path: desktop },
    { label: '当前工作区', path: workspace },
  ];
  if (!isRootPath(siblingParent)) {
    candidates.push({ label: '同级项目目录', path: siblingParent });
  }

  const seen = new Set<string>();
  const result: Array<{ label: string; path: string }> = [];
  for (const item of candidates) {
    const resolved = path.resolve(item.path);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    if (!(await isDirectory(resolved))) continue;
    seen.add(key);
    result.push({ label: item.label, path: resolved });
  }
  return result;
}

export async function listDirectories(
  targetPath: string | undefined,
  defaultRoot: string,
  includeHidden = false
): Promise<DirectoryListing> {
  const { dir: currentPath, requestedExists } = await resolveNearestDirectory(
    targetPath,
    defaultRoot
  );
  const parentCandidate = path.dirname(currentPath);
  const parentPath = parentCandidate === currentPath ? null : parentCandidate;

  const [roots, quickPaths, rawDirents] = await Promise.all([
    getFilesystemRoots(),
    buildQuickPaths(defaultRoot),
    fs.readdir(currentPath, { withFileTypes: true }).catch(() => []),
  ]);

  const dirCandidates: Array<{ name: string; fullPath: string }> = [];
  for (const d of rawDirents) {
    if (!includeHidden && d.name.startsWith('.')) continue;
    if (process.platform === 'win32' && WIN_SKIP_DIRS.has(d.name.toLowerCase())) continue;

    const fullPath = path.join(currentPath, d.name);
    if (d.isDirectory()) {
      dirCandidates.push({ name: d.name, fullPath });
    } else if (d.isSymbolicLink() && (await isDirectory(fullPath))) {
      dirCandidates.push({ name: d.name, fullPath });
    }
  }

  dirCandidates.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const truncated = dirCandidates.length > MAX_LIST_ENTRIES;
  const sliced = truncated ? dirCandidates.slice(0, MAX_LIST_ENTRIES) : dirCandidates;

  const entries: DirectoryEntry[] = await Promise.all(
    sliced.map(async (item) => {
      let isGitRepo = false;
      try {
        await fs.access(path.join(item.fullPath, '.git'));
        isGitRepo = true;
      } catch {
        isGitRepo = false;
      }
      return {
        name: item.name,
        path: item.fullPath,
        isGitRepo,
      };
    })
  );

  return {
    currentPath,
    parentPath,
    roots,
    quickPaths,
    entries,
    requestedExists,
    truncated,
  };
}

const WIN_FOLDER_PICKER_PS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$code = @"
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class NativeFolderPicker {
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    private class FileOpenDialog {}

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileDialog {
        [PreserveSig] int Show(IntPtr parent);
        void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
        void SetFileTypeIndex(uint iFileType);
        void GetFileTypeIndex(out uint piFileType);
        void Advise(IntPtr pfde, out uint pdwCookie);
        void Unadvise(uint dwCookie);
        void SetOptions(uint fos);
        void GetOptions(out uint pfos);
        void SetDefaultFolder(IShellItem psi);
        void SetFolder(IShellItem psi);
        void GetFolder(out IShellItem ppsi);
        void GetCurrentSelection(out IShellItem ppsi);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
        void GetResult(out IShellItem ppsi);
        void AddPlace(IShellItem psi, int alignment);
        void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
        void Close(int hr);
        void SetClientGuid(ref Guid guid);
        void ClearClientData();
        void SetFilter(IntPtr pFilter);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem {
        void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
        void GetParent(out IShellItem ppsi);
        void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
        void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
        void Compare(IShellItem psi, uint hint, out int piOrder);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
    private static extern int SHCreateItemFromParsingName(string pszPath, IntPtr pbc, ref Guid riid, out IShellItem ppv);

    public static string Pick(string initialPath, string title) {
        var dialog = (IFileDialog)new FileOpenDialog();
        uint options;
        dialog.GetOptions(out options);
        dialog.SetOptions(options | 0x00000020 | 0x00000040 | 0x00000800);
        if (!string.IsNullOrEmpty(title)) {
            dialog.SetTitle(title);
        }
        if (!string.IsNullOrEmpty(initialPath) && System.IO.Directory.Exists(initialPath)) {
            var iid = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
            IShellItem folder;
            if (SHCreateItemFromParsingName(initialPath, IntPtr.Zero, ref iid, out folder) == 0 && folder != null) {
                dialog.SetFolder(folder);
            }
        }
        var owner = new Form();
        owner.TopMost = true;
        owner.Opacity = 0;
        owner.ShowInTaskbar = false;
        owner.FormBorderStyle = FormBorderStyle.None;
        owner.StartPosition = FormStartPosition.Manual;
        owner.Location = new Point(-32000, -32000);
        owner.Size = new Size(1, 1);
        try {
            owner.Show();
            owner.Activate();
            int hr = dialog.Show(owner.Handle);
            if (hr == 0) {
                IShellItem item;
                dialog.GetResult(out item);
                if (item != null) {
                    string selected;
                    item.GetDisplayName(0x80058000, out selected);
                    return selected;
                }
            }
            return null;
        } finally {
            try { owner.Close(); } catch {}
            owner.Dispose();
        }
    }
}
"@
Add-Type -TypeDefinition $code -Language CSharp -ReferencedAssemblies System.Windows.Forms,System.Drawing
$selected = [NativeFolderPicker]::Pick($env:AM_PICKER_INITIAL_DIR, $env:AM_PICKER_TITLE)
if ($null -ne $selected -and $selected.Length -gt 0) {
    [Console]::Out.WriteLine("SELECTED:" + $selected)
} else {
    [Console]::Out.WriteLine("CANCELLED")
}
`;

export async function pickNativeDirectory(
  initialPath?: string,
  title = '选择本地项目文件夹'
): Promise<PickDirectoryResult> {
  if (pickerInFlight) {
    const err = new Error('文件夹选择窗口已打开，请先完成或取消当前选择') as Error & { code?: string };
    err.code = 'PICKER_BUSY';
    throw err;
  }

  pickerInFlight = true;
  try {
    const { dir: startDir } = await resolveNearestDirectory(initialPath, os.homedir());

    if (process.platform === 'win32') {
      const encoded = Buffer.from(WIN_FOLDER_PICKER_PS, 'utf16le').toString('base64');
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
        {
          env: {
            ...process.env,
            AM_PICKER_INITIAL_DIR: startDir,
            AM_PICKER_TITLE: title,
          },
          windowsHide: true,
          timeout: 180_000,
        }
      );

      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith('SELECTED:')) {
          const picked = line.slice('SELECTED:'.length).trim();
          if (picked) {
            return { cancelled: false, path: picked };
          }
        }
      }
      return { cancelled: true, path: null };
    }

    if (process.platform === 'darwin') {
      try {
        const { stdout } = await execFileAsync(
          'osascript',
          [
            '-e',
            'on run argv',
            '-e',
            'set startPath to POSIX file (item 1 of argv)',
            '-e',
            'set picked to choose folder with prompt (item 2 of argv) default location startPath',
            '-e',
            'return POSIX path of picked',
            '-e',
            'end run',
            startDir,
            title,
          ],
          { timeout: 180_000 }
        );
        const picked = stdout.trim().replace(/\/+$/, '') || '/';
        return { cancelled: false, path: picked };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('-128')) {
          return { cancelled: true, path: null };
        }
        throw err;
      }
    }

    // Linux: try zenity, fallback to kdialog
    const trailingSlashStart = startDir.endsWith('/') ? startDir : `${startDir}/`;
    try {
      const { stdout } = await execFileAsync(
        'zenity',
        [
          '--file-selection',
          '--directory',
          `--title=${title}`,
          `--filename=${trailingSlashStart}`,
        ],
        { timeout: 180_000 }
      );
      const picked = stdout.trim();
      return picked ? { cancelled: false, path: picked } : { cancelled: true, path: null };
    } catch (zenityErr) {
      const code = (zenityErr as { code?: number | string } | null)?.code;
      if (code === 1) {
        return { cancelled: true, path: null };
      }
      try {
        const { stdout } = await execFileAsync(
          'kdialog',
          ['--getexistingdirectory', startDir, '--title', title],
          { timeout: 180_000 }
        );
        const picked = stdout.trim();
        return picked ? { cancelled: false, path: picked } : { cancelled: true, path: null };
      } catch (kdialogErr) {
        const kCode = (kdialogErr as { code?: number | string } | null)?.code;
        if (kCode === 1) {
          return { cancelled: true, path: null };
        }
        throw kdialogErr;
      }
    }
  } finally {
    pickerInFlight = false;
  }
}
