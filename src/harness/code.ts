import fs from 'node:fs';
import path from 'node:path';
import { createCoderSession } from '../agent/coder';
import { critique, formatScores, type Critique } from '../agent/critic';
import { critiquePrompt, fixPrompt, milestonePrompt } from '../agent/prompts';
import { requireRoleModel, SETTINGS } from '../config';
import { throwIfAborted } from '../orchestrator/types';
import { fileTree, gitCommit, type GameState } from '../project/workspace';
import { errorMessage, indent, truncate } from '../util';
import type { Scenario } from '../verify/types';
import { formatReport, verifyGame } from '../verify/verifier';
import type { ExecContext, TaskResult } from './context';
import { manifestSummary } from './manifest';

export const RELEASE_ID = 'release';

const codeDone = (state: GameState, id: string) => state.tasks[`code.${id}`]?.status === 'done';

/**
 * 某个里程碑的验证配置：当前里程碑场景 + 之前已完成里程碑的回归场景 + getState 契约字段。
 * milestoneId 为 release 时返回全部里程碑的场景（发布前全量回归）。
 */
export function checkConfig(state: GameState, milestoneId: string): { scenarios: Scenario[]; requiredStatePaths: string[] } {
  const plan = state.design.plan!;
  const all = milestoneId === RELEASE_ID;
  const index = all ? plan.milestones.length - 1 : plan.milestones.findIndex((m) => m.id === milestoneId);
  if (index < 0) throw new Error(`没有里程碑 ${milestoneId}，可选：${plan.milestones.map((m) => m.id).join(', ')}, ${RELEASE_ID}`);
  const scenarios: Scenario[] = [];
  plan.milestones.slice(0, index + 1).forEach((m, i) => {
    if (all || i === index) scenarios.push(...m.scenarios.map((s) => ({ ...s, name: `[${m.id}] ${s.name}` })));
    else if (codeDone(state, m.id)) scenarios.push(...m.scenarios.map((s) => ({ ...s, name: `[回归 ${m.id}] ${s.name}` })));
  });
  const requiredStatePaths = plan.stateContract
    .filter((f) => {
      const i = plan.milestones.findIndex((m) => m.id === f.since);
      return i >= 0 && i <= index;
    })
    .map((f) => f.path);
  return { scenarios, requiredStatePaths };
}

export function artDirection(state: GameState): string {
  const b = state.design.artBible;
  if (!b) return '（无）';
  return [
    `风格：${b.styleName}（${b.keywords.join('、')}）`,
    `色板：${b.palette.map((c) => `${c.name} ${c.hex}（${c.usage}）`).join('；')}`,
    `光照：${b.lighting}`,
    `材质：${b.materials}`,
    `造型：${b.shapeLanguage}`,
    `UI：${b.uiStyle}`,
  ].join('\n');
}

/** 代码里程碑：编码 → 构建/运行/场景验证 → 视觉评审，多轮迭代 */
export async function runCode(ctx: ExecContext): Promise<TaskResult> {
  const { state, dir } = ctx;
  const plan = state.design.plan!;
  const index = plan.milestones.findIndex((m) => m.id === ctx.task.milestoneId);
  const m = plan.milestones[index];
  if (!m) throw new Error(`代码计划中没有里程碑 ${ctx.task.milestoneId}`);
  const { scenarios, requiredStatePaths } = checkConfig(state, m.id);
  let checkNo = 0;
  const verify = (label: string) => verifyGame(dir, { scenarios, requiredStatePaths, outDir: path.join(ctx.runDir, label) });

  const coderRef = requireRoleModel('coder');
  const session = createCoderSession(coderRef, {
    gameDir: dir,
    gameName: state.name,
    milestoneId: m.id,
    orchestrator: ctx.orchestrator,
    skills: ctx.skills,
    signal: ctx.signal,
    transcriptPath: path.join(ctx.runDir, 'transcript.jsonl'),
    onEvent: (ev) => ctx.events?.recordAgentEvent(state.name, ev, ctx.task.id),
    runChecks: async () => formatReport(await verify(`check-${String(++checkNo).padStart(2, '0')}`)),
  });

  const doneSummaries = plan.milestones
    .slice(0, index)
    .filter((x) => codeDone(state, x.id))
    .map((x) => `- ${x.id} ${x.title}：${state.tasks[`code.${x.id}`]?.summary ?? ''}`);
  let message = milestonePrompt({
    plan,
    gdd: state.design.gdd ?? '',
    milestone: m,
    index,
    doneSummaries,
    fileList: fileTree(dir),
    artDirection: artDirection(state),
    techDesign: state.design.techDesign ?? '',
    manifest: manifestSummary(dir),
  });

  const notes: string[] = [];
  let lastCritique: Critique | null = null;
  try {
    for (let round = 1; round <= SETTINGS.maxFixRounds; round++) {
      throwIfAborted(ctx.signal);
      ctx.log(`第 ${round}/${SETTINGS.maxFixRounds} 轮编码（${session.orchestrator} · ${coderRef.provider}:${coderRef.model}）`);
      const summary = await session.send(message);
      throwIfAborted(ctx.signal);
      const report = await verify(`round-${round}`);
      throwIfAborted(ctx.signal);
      ctx.log(`验证结果\n${indent(formatReport(report), '    ')}`);
      if (!report.ok) {
        notes.push(`第 ${round} 轮验证未通过`);
        message = fixPrompt(report, round);
        continue;
      }
      if (ctx.critic) {
        try {
          lastCritique = await critique(ctx.critic, {
            plan,
            artDirection: artDirection(state),
            milestone: m,
            report,
            threshold: SETTINGS.criticThreshold,
          });
          ctx.log(`视觉评审 ${lastCritique.score}/10（${formatScores(lastCritique)}）：${lastCritique.summary}`);
          notes.push(`第 ${round} 轮评审 ${lastCritique.score}/10`);
        } catch (e) {
          notes.push(`视觉评审失败：${errorMessage(e)}`);
          lastCritique = null;
        }
        if (lastCritique && !lastCritique.pass && round < SETTINGS.maxFixRounds) {
          message = critiquePrompt(lastCritique);
          continue;
        }
      }
      if (lastCritique && !lastCritique.pass) {
        if (SETTINGS.criticBlocking) {
          return {
            status: 'failed',
            summary: `自动化测试已通过，但视觉评审 ${lastCritique.score}/10 低于阈值 ${SETTINGS.criticThreshold}（CRITIC_BLOCKING=0 可改为不拦截）：${truncate(lastCritique.summary, 300)}`,
            score: lastCritique.score,
            notes: [...notes, ...lastCritique.issues.slice(0, 5).map((i) => `评审：${i}`)],
            artifacts: report.screenshots,
          };
        }
        notes.push(`视觉评审 ${lastCritique.score}/10 未达阈值，但自动化测试已通过`);
      }
      gitCommit(dir, `feat(${m.id}): ${m.title}`);
      return { status: 'done', summary: truncate(summary, 600), score: lastCritique?.score, notes, artifacts: report.screenshots };
    }
  } finally {
    await session.close();
  }
  return { status: 'failed', summary: `${SETTINGS.maxFixRounds} 轮后仍未通过验证，报告见 ${path.relative(dir, ctx.runDir)}`, notes };
}

/** 里程碑之外的修复会话（QA 发现回归时使用） */
export async function runFixSession(ctx: ExecContext, message: string, verify: () => Promise<boolean>): Promise<boolean> {
  const session = createCoderSession(requireRoleModel('coder'), {
    gameDir: ctx.dir,
    gameName: ctx.state.name,
    milestoneId: RELEASE_ID,
    orchestrator: ctx.orchestrator,
    skills: ctx.skills,
    signal: ctx.signal,
    transcriptPath: path.join(ctx.runDir, 'fix-transcript.jsonl'),
    onEvent: (ev) => ctx.events?.recordAgentEvent(ctx.state.name, ev, ctx.task.id),
    runChecks: async () => formatReport(await verifyGame(ctx.dir, { ...checkConfig(ctx.state, RELEASE_ID), outDir: path.join(ctx.runDir, 'fix-check') })),
  });
  try {
    for (let round = 1; round <= SETTINGS.maxFixRounds; round++) {
      throwIfAborted(ctx.signal);
      ctx.log(`QA 修复第 ${round} 轮`);
      await session.send(message);
      throwIfAborted(ctx.signal);
      if (await verify()) return true;
      message = '全量回归仍未通过，请继续根据最新报告修复（可调用检查查看详情）。';
    }
    return false;
  } finally {
    await session.close();
  }
}

export const distDir = (dir: string) => path.join(dir, 'dist');
export const hasDist = (dir: string) => fs.existsSync(path.join(distDir(dir), 'index.html'));
