import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorkspaceMode } from '@agent-manager/shared';

const execFileAsync = promisify(execFile);

export class WorkspaceManager {
  readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  async prepareWorkspace(params: {
    runId: string;
    nodeId: string;
    repoRoot: string;
    workspaceMode: WorkspaceMode;
  }): Promise<{ workspacePath: string; branchName?: string; note?: string }> {
    const { runId, nodeId, repoRoot, workspaceMode } = params;
    const safeNode = nodeId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24);
    const workDir = path.join(this.dataDir, 'runs', runId, 'wt', safeNode);
    await fs.mkdir(path.dirname(workDir), { recursive: true });

    if (workspaceMode === 'shared-readonly' && repoRoot) {
      try {
        await fs.access(repoRoot);
        return { workspacePath: repoRoot };
      } catch {
        // fallback to isolated dir
      }
    }

    if (workspaceMode === 'git-worktree' && repoRoot) {
      const isGitRepo = await this.hasCommits(repoRoot);
      if (isGitRepo) {
        const branchName = `am/${runId.slice(-6)}/${safeNode}`;
        try {
          await fs.rm(workDir, { recursive: true, force: true });
          await execFileAsync(
            'git',
            ['-c', 'core.longpaths=true', 'worktree', 'add', '-b', branchName, workDir],
            { cwd: repoRoot, timeout: 15000 }
          );
          return { workspacePath: workDir, branchName };
        } catch (err) {
          await fs.mkdir(workDir, { recursive: true });
          return {
            workspacePath: workDir,
            note: `git worktree 创建失败，已降级为独立隔离目录: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
    }

    await fs.mkdir(workDir, { recursive: true });
    return { workspacePath: workDir };
  }

  async cleanupRunWorktrees(repoRoot: string, runId: string): Promise<void> {
    if (!repoRoot) return;
    const isGit = await this.hasCommits(repoRoot);
    if (!isGit) return;

    const wtParent = path.join(this.dataDir, 'runs', runId, 'wt');
    const entries = await fs.readdir(wtParent, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const workDir = path.join(wtParent, entry.name);
      await execFileAsync('git', ['worktree', 'remove', '--force', workDir], {
        cwd: repoRoot,
        timeout: 10000,
      }).catch(() => {});
    }

    await execFileAsync('git', ['worktree', 'prune'], {
      cwd: repoRoot,
      timeout: 5000,
    }).catch(() => {});

    const branchPrefix = `am/${runId.slice(-6)}/`;
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['branch', '--list', `${branchPrefix}*`, '--format=%(refname:short)'],
        { cwd: repoRoot, timeout: 5000 }
      );
      for (const raw of stdout.split(/\r?\n/)) {
        const branch = raw.trim();
        if (branch.startsWith(branchPrefix)) {
          await execFileAsync('git', ['branch', '-D', branch], {
            cwd: repoRoot,
            timeout: 5000,
          }).catch(() => {});
        }
      }
    } catch {
      // ignore non-fatal branch cleanup error
    }
  }

  private async hasCommits(repoRoot: string): Promise<boolean> {
    try {
      await execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], {
        cwd: repoRoot,
        timeout: 3000,
      });
      return true;
    } catch {
      return false;
    }
  }
}
