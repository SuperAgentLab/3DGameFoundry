import fs from 'node:fs';
import path from 'node:path';
import { critique, formatScores, type Critique } from '../agent/critic';
import { critiquePrompt, fixPrompt } from '../agent/prompts';
import { SETTINGS } from '../config';
import { gitCommit } from '../project/workspace';
import { errorMessage } from '../util';
import type { VerifyReport } from '../verify/types';
import { formatReport, verifyGame } from '../verify/verifier';
import { artDirection, checkConfig, distDir, RELEASE_ID, runFixSession } from './code';
import type { ExecContext, TaskResult } from './context';
import { readManifest } from './manifest';
import { sceneDeliverables } from './scene';

/** 发布预算（网页游戏的常规上限，可用环境变量覆盖） */
const BUDGET = {
  bundleMB: Number(process.env.BUDGET_BUNDLE_MB) || 80,
  triangles: Number(process.env.BUDGET_TRIANGLES) || 400_000,
  minFps: Number(process.env.BUDGET_MIN_FPS) || 20,
};

function dirSize(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let n = 0;
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name);
    n += d.isDirectory() ? dirSize(p) : fs.statSync(p).size;
  }
  return n;
}

interface BudgetCheck {
  name: string;
  value: string;
  limit: string;
  ok: boolean;
}

function budgetChecks(ctx: ExecContext, report: VerifyReport): BudgetCheck[] {
  const manifest = Object.values(readManifest(ctx.dir).assets);
  // 关卡 glb 已包含摆放进去的资产实例，这些资产不再重复计数
  const placed = new Set(manifest.some((e) => e.id === 'level') ? (ctx.state.design.level?.objects ?? []).map((o) => o.assetId) : []);
  const counted = manifest.filter((e) => !placed.has(e.id));
  const tris = counted.reduce((n, e) => n + (e.stats?.triangles ?? 0), 0);
  const mb = dirSize(distDir(ctx.dir)) / 1024 / 1024;
  const checks: BudgetCheck[] = [
    { name: '发布包体积', value: `${mb.toFixed(1)} MB`, limit: `≤ ${BUDGET.bundleMB} MB`, ok: mb <= BUDGET.bundleMB },
    { name: '资产三角面合计', value: tris.toLocaleString(), limit: `≤ ${BUDGET.triangles.toLocaleString()}`, ok: tris <= BUDGET.triangles },
  ];
  if (report.runtime.fps !== undefined) {
    // 无头浏览器是软件渲染（swiftshader），帧率只作相对参考
    checks.push({ name: '帧率（软件渲染）', value: `${report.runtime.fps}`, limit: `≥ ${BUDGET.minFps}`, ok: report.runtime.fps >= BUDGET.minFps });
  }
  for (const e of manifest) {
    if (e.kind === 'model' && e.stats?.maxTextureSize && e.stats.maxTextureSize > 2048) {
      checks.push({ name: `${e.id} 贴图尺寸`, value: `${e.stats.maxTextureSize}px`, limit: '≤ 2048px', ok: false });
    }
  }
  return checks;
}

function writeCredits(ctx: ExecContext): string {
  const entries = Object.values(readManifest(ctx.dir).assets);
  const rows = entries.map(
    (e) => `| ${e.id} | ${e.name} | ${e.kind} | ${e.status} | ${e.source.provider} | ${e.source.license} |${e.source.taskId ? ` ${e.source.taskId}` : ' -'} |`,
  );
  const text = `# 资产来源与许可

> 由资产管线自动生成。AI 生成资产的使用须遵守对应服务（Seedream / Tripo / 混元3D）的条款；资源库资产请到来源仓库核对许可证后再商用。

| ID | 名称 | 类型 | 状态 | 来源 | 许可 | 任务 ID |
|---|---|---|---|---|---|---|
${rows.join('\n')}

引擎：three.js（MIT）、Vite（MIT）。
`;
  const file = path.join(ctx.dir, 'CREDITS.md');
  fs.writeFileSync(file, text);
  return file;
}

export async function runQA(ctx: ExecContext): Promise<TaskResult> {
  const { state, dir } = ctx;
  const plan = state.design.plan!;
  const cfg = checkConfig(state, RELEASE_ID);
  const notes: string[] = [];
  let n = 0;
  const verify = () => verifyGame(dir, { ...cfg, outDir: path.join(ctx.runDir, `regression-${++n}`) });

  ctx.log(`全量回归：${cfg.scenarios.length} 个场景，${cfg.requiredStatePaths.length} 个状态字段`);
  let report = await verify();
  ctx.log(formatReport(report));
  if (!report.ok) {
    notes.push('首次全量回归未通过，启动修复会话');
    const fixed = await runFixSession(ctx, `发布前全量回归未通过。请修复，不要删减已实现的功能或测试场景：\n\n${fixPrompt(report, 1)}`, async () => {
      report = await verify();
      ctx.log(formatReport(report));
      return report.ok;
    });
    if (!fixed) notes.push('修复会话结束后回归仍未通过');
  }

  const budgets = budgetChecks(ctx, report);
  for (const b of budgets) ctx.log(`预算 ${b.ok ? '✔' : '✘'} ${b.name}：${b.value}（${b.limit}）`);

  const review = async (): Promise<Critique | null> => {
    try {
      const c = await critique(ctx.critic!, {
        plan,
        artDirection: artDirection(state),
        milestone: {
          id: RELEASE_ID,
          title: '发布终审',
          stage: 'polish',
          goal: `整体评估《${plan.title}》是否达到可发布质量：${plan.summary}`,
          acceptance: plan.milestones.flatMap((m) => m.acceptance).slice(0, 20),
          scenarios: [],
        },
        report,
        threshold: SETTINGS.criticThreshold,
      });
      ctx.log(`终审 ${c.score}/10（${formatScores(c)}）：${c.summary}`);
      return c;
    } catch (e) {
      notes.push(`终审失败：${errorMessage(e)}`);
      return null;
    }
  };
  let final: Critique | null = null;
  if (ctx.critic && report.ok) {
    const first = await review();
    final = first;
    if (first && !first.pass) {
      notes.push(`终审 ${first.score}/10 未达阈值，启动修复会话`);
      const fixed = await runFixSession(ctx, `发布前终审未达标。不要删减已实现的功能或测试场景。\n\n${critiquePrompt(first)}`, async () => {
        report = await verify();
        ctx.log(formatReport(report));
        return report.ok;
      });
      if (fixed) final = (await review()) ?? first;
      else notes.push('终审修复后全量回归未通过');
    }
  }
  const criticBlocked = SETTINGS.criticBlocking && !!final && !final.pass;

  // 发布包：dist 拷贝到 release/
  const release = path.join(dir, 'release');
  if (report.ok) {
    fs.rmSync(release, { recursive: true, force: true });
    fs.cpSync(distDir(dir), release, { recursive: true });
  }
  const scene = sceneDeliverables(dir);
  if (report.ok && scene.nukxon.length) {
    fs.mkdirSync(path.join(release, 'vr'), { recursive: true });
    for (const f of scene.nukxon) fs.copyFileSync(f, path.join(release, 'vr', path.basename(f)));
  }
  const credits = writeCredits(ctx);

  const tasks = state.production?.tasks ?? [];
  const failedArt = tasks.filter((t) => t.kind !== 'code' && t.kind !== 'qa' && ['failed', 'blocked'].includes(state.tasks[t.id]?.status));
  const sceneTasks = tasks.filter((t) => t.phase === 'scene');
  const sceneSection = sceneTasks.length
    ? `## 场景（Blender / Nukxon）

${sceneTasks.map((t) => `- \`${t.id}\` ${state.tasks[t.id]?.status ?? 'pending'}：${state.tasks[t.id]?.summary ?? ''}`).join('\n')}
- VR 漫游包：${scene.nukxon.length ? scene.nukxon.map((f) => `\`release/vr/${path.basename(f)}\``).join('、') : '未导出（见 scene.vr 备注）'}

${scene.renders.map((f) => `![${path.basename(f)}](${path.relative(dir, f)})`).join('\n')}
`
    : '';
  const md = `# QA 报告：《${plan.title}》

- 时间：${new Date().toISOString()}
- 全量回归：${report.ok ? '✅ 通过' : '❌ 未通过'}（${report.scenarios.filter((s) => s.ok).length}/${report.scenarios.length} 个场景）
- 终审评分：${final ? `${final.score}/10 — ${final.summary}` : '未评审'}
- 发布包：${report.ok ? '`release/`（静态网站，可直接部署）' : '未生成'}

## 资源与性能预算

| 项 | 实际 | 预算 | 结果 |
|---|---|---|---|
${budgets.map((b) => `| ${b.name} | ${b.value} | ${b.limit} | ${b.ok ? '✅' : '⚠️'} |`).join('\n')}

## 自动化测试

\`\`\`
${formatReport(report)}
\`\`\`

## 终审意见

${final ? final.issues.map((i) => `- ${i}`).join('\n') || '- 无' : '- 未配置视觉评审模型'}

${sceneSection}
## 未完成的美术/场景任务

${failedArt.length ? failedArt.map((t) => `- \`${t.id}\` ${t.title}：${state.tasks[t.id].error ?? state.tasks[t.id].status}`).join('\n') : '- 无'}

## 截图

${report.screenshots.map((s) => `![](${path.relative(dir, s)})`).join('\n')}
`;
  fs.writeFileSync(path.join(dir, 'QA-REPORT.md'), md);
  gitCommit(dir, `release: QA ${report.ok ? '通过' : '未通过'}`);

  if (!report.ok) return { status: 'failed', summary: '全量回归未通过，见 QA-REPORT.md', notes };
  if (criticBlocked) {
    return {
      status: 'failed',
      summary: `回归通过，但终审 ${final!.score}/10 低于阈值 ${SETTINGS.criticThreshold}（CRITIC_BLOCKING=0 可改为不拦截），见 QA-REPORT.md`,
      score: final!.score,
      notes,
      artifacts: [path.join(dir, 'QA-REPORT.md'), credits, release],
    };
  }
  const over = budgets.filter((b) => !b.ok).map((b) => b.name);
  if (over.length) notes.push(`超出预算：${over.join('、')}`);
  return {
    status: 'done',
    summary: `回归通过${final ? `，终审 ${final.score}/10` : ''}${over.length ? `，${over.length} 项预算超标` : ''}；发布包 release/`,
    score: final?.score,
    notes,
    artifacts: [path.join(dir, 'QA-REPORT.md'), credits, release],
  };
}
