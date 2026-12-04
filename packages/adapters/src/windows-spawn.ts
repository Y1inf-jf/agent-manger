import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import type { InvocationSpec } from './types.js';

const execFileAsync = promisify(execFile);

function expandWinEnvVars(input: string): string {
  return input.replace(/%([^%]+)%/g, (match, varName: string) => {
    const exact = process.env[varName];
    if (exact !== undefined) return exact;
    const upper = varName.toUpperCase();
    for (const [k, v] of Object.entries(process.env)) {
      if (k.toUpperCase() === upper && v !== undefined) return v;
    }
    return match;
  });
}

export async function resolveExecutable(cmdOrPath: string): Promise<string | null> {
  const trimmed = expandWinEnvVars(cmdOrPath.trim());
  if (!trimmed) return null;

  if (path.isAbsolute(trimmed) || trimmed.includes('\\') || trimmed.includes('/')) {
    try {
      await fs.access(trimmed);
      return trimmed;
    } catch {
      return null;
    }
  }

  const finder = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const { stdout } = await execFileAsync(finder, [trimmed], { timeout: 5000 });
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length > 0) {
      if (process.platform === 'win32') {
        const preferred = lines.find((l) => /\.(ps1|cmd|exe|bat)$/i.test(l));
        return preferred ?? lines[0];
      }
      return lines[0];
    }
  } catch {
    // Fall through to expanded PATH lookup on Windows (handles unexpanded %LOCALAPPDATA% entries)
  }

  if (process.platform === 'win32') {
    const pathEntries = (process.env.PATH ?? '')
      .split(';')
      .map((entry) => expandWinEnvVars(entry.trim().replace(/^"|"$/g, '')))
      .filter(Boolean);
    const hasExt = /\.(exe|cmd|bat|ps1)$/i.test(trimmed);
    const candidates = hasExt
      ? [trimmed]
      : [`${trimmed}.exe`, `${trimmed}.cmd`, `${trimmed}.bat`, `${trimmed}.ps1`, trimmed];

    for (const dir of pathEntries) {
      for (const name of candidates) {
        const full = path.join(dir, name);
        try {
          await fs.access(full);
          return full;
        } catch {
          // continue searching
        }
      }
    }
  }

  return null;
}

function quotePowershellArg(arg: string): string {
  return `'${arg.replace(/'/g, "''")}'`;
}

export function wrapCommandForWindows(
  command: string,
  args: string[]
): { command: string; args: string[] } {
  if (process.platform !== 'win32') {
    return { command, args: [...args] };
  }
  const lower = command.toLowerCase();
  if (lower.endsWith('.ps1')) {
    const psCmd = [
      '[Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()',
      `& ${quotePowershellArg(command)} ${args.map(quotePowershellArg).join(' ')}`,
    ].join('; ');
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
    };
  }
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', command, ...args],
    };
  }
  return { command, args: [...args] };
}

export async function runVersionProbe(
  executablePath: string,
  versionArgs: string[] = ['--version']
): Promise<{ resolvedPath: string | null; version?: string; error?: string }> {
  const resolved = await resolveExecutable(executablePath);
  if (!resolved) {
    return { resolvedPath: null, error: `未找到可执行文件: ${executablePath}` };
  }

  try {
    const spec: InvocationSpec = {
      command: resolved,
      args: versionArgs,
      cwd: process.cwd(),
      env: {},
      tempFilesToCleanup: [],
    };
    const lines: string[] = [];
    const { promise } = spawnCliProcess(
      spec,
      (line) => lines.push(line),
      (line) => lines.push(line),
      { timeoutMs: 8000 }
    );
    const { exitCode } = await promise;
    const output = lines.join(' ').trim();
    if (exitCode === 0 && output) {
      return { resolvedPath: resolved, version: output.split(/\r?\n/)[0].slice(0, 120) };
    }
    return {
      resolvedPath: resolved,
      version: output || undefined,
      error: exitCode === 0 ? undefined : `退出码 ${exitCode}: ${output}`,
    };
  } catch (err) {
    return {
      resolvedPath: resolved,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function killProcessTree(pid: number): Promise<void> {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5000 });
      return;
    } catch {
      // Process may have already exited
    }
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 400));
    try {
      process.kill(pid, 0);
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process already terminated (ESRCH)
    }
  }
}

export function spawnCliProcess(
  spec: InvocationSpec,
  onStdoutLine: (line: string) => void,
  onStderrLine: (line: string) => void,
  options?: { timeoutMs?: number }
): {
  pid: number | undefined;
  cancel: () => Promise<void>;
  promise: Promise<{ exitCode: number | null; timedOut: boolean }>;
} {
  const wrapped = wrapCommandForWindows(spec.command, spec.args);
  const spawnCmd = wrapped.command;
  const spawnArgs = wrapped.args;

  const child = spawn(spawnCmd, spawnArgs, {
    cwd: spec.cwd,
    env: {
      ...process.env,
      PYTHONUTF8: '1',
      LANG: 'C.UTF-8',
      NO_COLOR: '1',
      ...spec.env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  if (spec.stdinPrompt) {
    child.stdin.write(spec.stdinPrompt, 'utf8');
  }
  child.stdin.end();

  const rlOut = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rlOut.on('line', (line) => onStdoutLine(line));

  const rlErr = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
  rlErr.on('line', (line) => onStderrLine(line));

  let timedOut = false;
  let timeoutHandle: NodeJS.Timeout | undefined;
  if (options?.timeoutMs && options.timeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        void killProcessTree(child.pid);
      }
    }, options.timeoutMs);
  }

  const cancel = async () => {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (child.pid) {
      await killProcessTree(child.pid);
    }
  };

  const promise = new Promise<{ exitCode: number | null; timedOut: boolean }>((resolve, reject) => {
    child.once('error', (err) => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      rlOut.close();
      rlErr.close();
      reject(err);
    });
    child.once('close', (code) => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      rlOut.close();
      rlErr.close();
      resolve({ exitCode: code, timedOut });
    });
  });

  return { pid: child.pid, cancel, promise };
}
