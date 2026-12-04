import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ContextArtifact,
  ContextAuditSource,
  ContextEdge,
  NodeExecution,
  TaskNode,
  WorkflowGraph,
} from '@agent-manager/shared';
import type { AppDatabase } from './db.js';

export class ContextHub {
  readonly dataDir: string;
  readonly db: AppDatabase;

  constructor(dataDir: string, db: AppDatabase) {
    this.dataDir = dataDir;
    this.db = db;
  }

  async saveArtifact(params: {
    runId: string;
    nodeId: string;
    round: number;
    name: string;
    kind: ContextArtifact['kind'];
    content: string;
    summary?: string;
  }): Promise<ContextArtifact> {
    const dir = path.join(this.dataDir, 'runs', params.runId, 'artifacts', params.nodeId);
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, params.name);
    await fs.writeFile(filePath, params.content, 'utf8');

    const sha256 = crypto.createHash('sha256').update(params.content, 'utf8').digest('hex');
    const summaryText =
      params.summary ??
      params.content
        .replace(/\r?\n+/g, ' ')
        .trim()
        .slice(0, 260);

    const artifact: ContextArtifact = {
      id: `art_${params.nodeId}_${params.round}_${Date.now().toString(36)}`,
      runId: params.runId,
      nodeId: params.nodeId,
      round: params.round,
      name: params.name,
      kind: params.kind,
      filePath,
      contentPreview: params.content.slice(0, 4000),
      summary: summaryText,
      sha256,
      createdAt: new Date().toISOString(),
    };
    this.db.upsertArtifact(artifact);
    return artifact;
  }

  async prepareNodeContext(params: {
    runId: string;
    graph: WorkflowGraph;
    node: TaskNode;
    round: number;
    executions: NodeExecution[];
    artifacts: ContextArtifact[];
  }): Promise<{
    briefPath?: string;
    briefPreview?: string;
    injectedSources: ContextAuditSource[];
    blockedSources: ContextAuditSource[];
  }> {
    const { runId, graph, node, round, executions, artifacts } = params;
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
    const incomingEdges = graph.edges.filter((e) => e.targetNodeId === node.id);

    const injectedSources: ContextAuditSource[] = [];
    const blockedSources: ContextAuditSource[] = [];
    const briefSections: string[] = [];

    const incomingSourceIds = new Set(incomingEdges.map((e) => e.sourceNodeId));

    for (const edge of incomingEdges) {
      const srcNode = nodeById.get(edge.sourceNodeId);
      const srcTitle = srcNode?.title ?? edge.sourceNodeId;
      const policy = edge.policy;

      if (policy.shareMode === 'isolated') {
        blockedSources.push({
          nodeId: edge.sourceNodeId,
          nodeTitle: srcTitle,
          reason: '连线策略设为「🔒 互相隔离」',
          shareMode: 'isolated',
        });
        continue;
      }

      if (policy.timing === 'on_verify_fail' && round <= 1) {
        blockedSources.push({
          nodeId: edge.sourceNodeId,
          nodeTitle: srcTitle,
          reason: '策略为「仅验收失败打回时注入」，首轮未解锁',
          shareMode: policy.shareMode,
        });
        continue;
      }

      if (policy.timing === 'on_demand_mcp') {
        blockedSources.push({
          nodeId: edge.sourceNodeId,
          nodeTitle: srcTitle,
          reason: '配置为按需 MCP 拉取，启动前未预注入',
          shareMode: policy.shareMode,
        });
        continue;
      }

      const srcArtifacts = artifacts
        .filter((a) => a.nodeId === edge.sourceNodeId)
        .sort((a, b) => b.round - a.round);

      const latestArt = srcArtifacts[0];
      let contentToInject = '';

      if (policy.shareMode === 'summary') {
        contentToInject = latestArt?.summary ?? '（上游未生成摘要）';
      } else if (policy.shareMode === 'full_trace') {
        const latestExec = executions
          .filter((ex) => ex.nodeId === edge.sourceNodeId)
          .sort((a, b) => b.round - a.round)[0];
        contentToInject = latestExec?.outputText ?? latestArt?.contentPreview ?? '';
      } else {
        // artifact_only / diff_only / structured_fields
        if (latestArt) {
          try {
            contentToInject = await fs.readFile(latestArt.filePath, 'utf8');
          } catch {
            contentToInject = latestArt.contentPreview ?? '';
          }
        }
      }

      const maxChars = (policy.filter?.maxTokens ?? 4000) * 3;
      if (contentToInject.length > maxChars) {
        contentToInject = `${contentToInject.slice(0, maxChars)}\n\n...[已按 maxTokens 策略截断]`;
      }

      if (contentToInject) {
        injectedSources.push({
          nodeId: edge.sourceNodeId,
          nodeTitle: srcTitle,
          reason: `按「${policy.shareMode} / ${policy.timing}」注入最终产物`,
          shareMode: policy.shareMode,
        });

        briefSections.push(
          [
            `## 来自上游节点：${srcTitle} (\`${edge.sourceNodeId}\`)`,
            `- 共享模式：\`${policy.shareMode}\` · 触发时机：\`${policy.timing}\``,
            '',
            contentToInject,
          ].join('\n')
        );
      }
    }

    // Explicitly audit peer nodes with no active incoming context edge (blind isolation)
    for (const peer of graph.nodes) {
      if (peer.id === node.id) continue;
      if (!incomingSourceIds.has(peer.id) && !isDownstreamOf(graph.edges, node.id, peer.id)) {
        blockedSources.push({
          nodeId: peer.id,
          nodeTitle: peer.title,
          reason: '并行盲跑隔离（无上下文连线，互相不可见）',
          shareMode: 'isolated',
        });
      }
    }

    // For review_loop return to worker (round > 1), inject latest review feedback from reviewer node
    if (round > 1) {
      const reviewEdges = graph.edges.filter(
        (e) => e.sourceNodeId === node.id && e.edgeKind === 'review_loop'
      );
      for (const revEdge of reviewEdges) {
        const reviewerNode = nodeById.get(revEdge.targetNodeId);
        const revArt = artifacts
          .filter((a) => a.nodeId === revEdge.targetNodeId)
          .sort((a, b) => b.round - a.round)[0];
        if (revArt) {
          let revText = revArt.contentPreview ?? '';
          try {
            revText = await fs.readFile(revArt.filePath, 'utf8');
          } catch {
            // fallback to preview
          }
          injectedSources.push({
            nodeId: revEdge.targetNodeId,
            nodeTitle: reviewerNode?.title ?? revEdge.targetNodeId,
            reason: `第 ${round} 轮返修注入盲审意见`,
            shareMode: 'artifact_only',
          });
          briefSections.push(
            [
              `## 第 ${round - 1} 轮独立盲审意见（请针对性修复）`,
              '',
              revText,
            ].join('\n')
          );
        }
      }
    }

    if (briefSections.length === 0) {
      return {
        injectedSources,
        blockedSources,
      };
    }

    const briefContent = [
      `# Context Brief for ${node.title} (\`${node.id}\`, Round ${round})`,
      '',
      '> 本文件由 Agent Manager Context Hub 根据共享策略自动装配，仅包含策略允许可见的上游结果。',
      '',
      ...briefSections,
    ].join('\n\n---\n\n');

    const briefsDir = path.join(this.dataDir, 'runs', runId, 'briefs');
    await fs.mkdir(briefsDir, { recursive: true });
    const briefPath = path.join(briefsDir, `${node.id}_r${round}.md`);
    await fs.writeFile(briefPath, briefContent, 'utf8');

    return {
      briefPath,
      briefPreview: briefContent.slice(0, 4000),
      injectedSources,
      blockedSources,
    };
  }
}

function isDownstreamOf(edges: ContextEdge[], sourceId: string, targetId: string): boolean {
  const visited = new Set<string>();
  const queue = [sourceId];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (curr === targetId) return true;
    if (visited.has(curr)) continue;
    visited.add(curr);
    for (const edge of edges) {
      if (edge.sourceNodeId === curr) {
        queue.push(edge.targetNodeId);
      }
    }
  }
  return false;
}
