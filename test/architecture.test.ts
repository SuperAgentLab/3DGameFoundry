import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  AbortError,
  buildCopilotCliArgs,
  discoverSkills,
  formatSkillsPrompt,
  HarnessBuilder,
  listOrchestrators,
  loadSkills,
  parseCopilotJsonLine,
  registerOrchestrator,
  resolveOrchestratorId,
  type HarnessEvent,
  type HarnessSession,
  type HarnessSessionOptions,
  type IOrchestrator,
} from '../src/orchestrator';
import { ArtifactStore, createRuntimeApiHandler, EventBus, GameRuntime } from '../src/runtime';
import { log } from '../src/util';

describe('SkillLoader', () => {
  it('discovers built-in skills and parses YAML frontmatter', () => {
    const skills = discoverSkills();
    const q = skills.find((s) => s.name === 'threejs-quality');
    assert.ok(q, 'should discover skills/threejs-quality/SKILL.md');
    assert.match(q.description, /Three\.js/);
    assert.ok(q.content.includes('视觉层次与对比度'));
  });

  it('supports game-local override and formats prompt with references', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'game-agent-skills-'));
    try {
      const rootA = path.join(tmp, 'global');
      const rootB = path.join(tmp, 'local');
      fs.mkdirSync(path.join(rootA, 'demo-skill', 'references'), { recursive: true });
      fs.writeFileSync(path.join(rootA, 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: Global desc\n---\nGlobal body');
      fs.writeFileSync(path.join(rootA, 'demo-skill', 'references', 'guide.md'), '# Guide');

      fs.mkdirSync(path.join(rootB, 'demo-skill'), { recursive: true });
      fs.writeFileSync(path.join(rootB, 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\ndescription: Local override\n---\nLocal body');

      const loaded = loadSkills(['demo-skill'], [rootA, rootB]);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].description, 'Local override');
      assert.equal(loaded[0].content, 'Local body');

      const fromGlobal = loadSkills(['demo-skill'], [rootA]);
      const prompt = formatSkillsPrompt(fromGlobal);
      assert.ok(prompt.includes('## Skill: demo-skill — Global desc'));
      assert.ok(prompt.includes('guide.md'));

      assert.throws(() => loadSkills(['non-existent'], [rootA]), /找不到技能/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('HarnessBuilder & IOrchestrator', () => {
  it('registers builtin, cursor, and copilot orchestrators and resolves by provider or override', () => {
    const ids = listOrchestrators().map((o) => o.id);
    assert.ok(ids.includes('builtin'));
    assert.ok(ids.includes('cursor'));
    assert.ok(ids.includes('copilot'));

    assert.equal(resolveOrchestratorId({ provider: 'anthropic', model: 'claude-sonnet-4-5' }), 'builtin');
    assert.equal(resolveOrchestratorId({ provider: 'cursor', model: 'composer-2.5' }), 'cursor');
    assert.equal(resolveOrchestratorId({ provider: 'copilot', model: 'claude-sonnet-4.5' }), 'copilot');
    assert.equal(resolveOrchestratorId({ provider: 'anthropic', model: 'claude-sonnet-4-5' }, 'copilot'), 'copilot');
  });

  it('assembles skills, emits events, writes transcript JSONL, and propagates AbortSignal', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'game-agent-harness-'));
    try {
      let receivedOpts: HarnessSessionOptions | null = null;
      const stub: IOrchestrator = {
        id: 'stub-test',
        label: 'Stub Orchestrator',
        capabilities: {
          codingSession: true,
          textChat: true,
          vision: false,
          skills: true,
          mcp: true,
          streaming: true,
          abort: true,
        },
        isAvailable: () => ({ ok: true, detail: 'ok' }),
        createSession(opts): HarnessSession {
          receivedOpts = opts;
          return {
            orchestrator: 'stub-test',
            model: `${opts.model.provider}:${opts.model.model}`,
            async send(msg: string) {
              if (opts.signal?.aborted) throw new AbortError('aborted');
              opts.onEvent?.({ type: 'tool_start', toolName: 'write_file', timestamp: new Date().toISOString() });
              opts.onEvent?.({ type: 'usage', usage: { inputTokens: 120, outputTokens: 45 }, timestamp: new Date().toISOString() });
              opts.onEvent?.({ type: 'done', summary: `echo:${msg}`, finished: true, timestamp: new Date().toISOString() });
              return `echo:${msg}`;
            },
            async close() {},
          };
        },
      };
      registerOrchestrator(stub);

      const events: HarnessEvent[] = [];
      const transcript = path.join(tmp, 'transcript.jsonl');
      const controller = new AbortController();

      const session = HarnessBuilder.forCoding({
        model: { provider: 'copilot', model: 'auto' },
        gameDir: tmp,
        gameName: 'demo-game',
        milestoneId: 'm1',
        runChecks: async () => 'ok',
      })
        .withOrchestrator('stub-test')
        .withSkills(['threejs-quality'])
        .withSignal(controller.signal)
        .withEventSink((e) => events.push(e))
        .withTranscript(transcript)
        .buildSession();

      const out = await session.send('build m1');
      assert.equal(out, 'echo:build m1');
      assert.equal(receivedOpts!.skills.map((s) => s.name).join(','), 'threejs-quality');
      assert.ok(events.some((e) => e.type === 'session_start'));
      assert.ok(events.some((e) => e.type === 'tool_start' && e.toolName === 'write_file'));
      assert.ok(fs.existsSync(transcript));
      const lines = fs.readFileSync(transcript, 'utf8').trim().split('\n');
      assert.ok(lines.length >= 3);

      controller.abort();
      await assert.rejects(() => session.send('after-abort'), AbortError);
      await session.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Copilot CLI adapter helpers', () => {
  it('builds CLI args for coding session with resume and MCP config', () => {
    const { args, stdinText } = buildCopilotCliArgs({
      cwd: 'C:\\repo\\game',
      model: 'claude-sonnet-4.5',
      prompt: 'Implement m1',
      mode: 'coding',
      resumeSessionId: 'sess-123',
      addDirs: ['C:\\repo\\game'],
      mcpServers: { demo: { command: 'npx', args: ['-y', 'demo-mcp'] } },
    });
    assert.equal(stdinText, undefined);
    assert.ok(args.includes('--model'));
    assert.ok(args.includes('claude-sonnet-4.5'));
    assert.ok(args.includes('--allow-all-tools'));
    assert.ok(args.includes('--resume=sess-123'));
    assert.ok(args.includes('--additional-mcp-config'));
    assert.ok(args.includes('--no-ask-user'));
  });

  it('switches long prompts to stdin and attaches images in text mode', () => {
    const longPrompt = 'A'.repeat(5000);
    const { args, stdinText } = buildCopilotCliArgs({
      cwd: 'C:\\tmp\\review',
      model: 'auto',
      prompt: longPrompt,
      mode: 'text',
      attachments: ['C:\\tmp\\review\\img1.png'],
    });
    assert.equal(stdinText, longPrompt);
    assert.ok(!args.includes('--model'));
    assert.ok(!args.includes('--allow-all-tools'));
    assert.ok(args.includes('--no-custom-instructions'));
    assert.ok(args.includes('--attachment'));
    assert.ok(args.includes('C:\\tmp\\review\\img1.png'));
  });

  it('parses Copilot JSONL lines for sessionId, text, tool calls, and usage', () => {
    assert.equal(parseCopilotJsonLine('{"type":"session.start","data":{"sessionId":"abc-1"}}')?.sessionId, 'abc-1');
    assert.equal(parseCopilotJsonLine('{"type":"assistant.message","data":{"content":"Done!"}}')?.assistantText, 'Done!');
    assert.deepEqual(parseCopilotJsonLine('{"type":"tool.execution_start","data":{"toolName":"edit"}}')?.toolStart, { name: 'edit' });
    assert.deepEqual(parseCopilotJsonLine('{"type":"assistant.usage","data":{"inputTokens":10,"outputTokens":20}}')?.usage, {
      inputTokens: 10,
      outputTokens: 20,
    });
    assert.equal(parseCopilotJsonLine('plain text fallback')?.assistantText, 'plain text fallback');
  });
});

describe('GameRuntime, EventBus, ArtifactStore & REST API', () => {
  it('captures in-process logs via EventBus and supports AbortSignal stop', async () => {
    const runtime = new GameRuntime(new EventBus());
    const game = `__test-runtime-${Date.now()}`;
    const received: string[] = [];
    const unsub = runtime.events.subscribe(game, (event, data) => {
      if (event === 'log') received.push((data as { line: string }).line);
    });

    try {
      let release!: () => void;
      const waitGate = new Promise<void>((r) => (release = r));

      runtime.startJob(game, 'run', '测试任务', async (signal) => {
        log.info('step-one-log');
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new AbortError('stopped')), { once: true });
          waitGate.then(resolve);
        });
      });

      assert.equal(runtime.isRunning(game), true);
      await new Promise((r) => setTimeout(r, 30));
      runtime.stop(game);
      release();
      await runtime.waitJob(game);

      const job = runtime.getJob(game);
      assert.ok(job);
      assert.equal(job.running, false);
      assert.equal(job.stopped, true);
      assert.equal(job.exitCode, 130);
      assert.ok(received.some((l) => l.includes('step-one-log')));
      assert.ok(received.some((l) => l.includes('已停止')));
    } finally {
      unsub();
      runtime.dispose();
      fs.rmSync(path.join(process.cwd(), 'runs', game), { recursive: true, force: true });
    }
  });

  it('tracks telemetry and serves /api/skills and /api/orchestrators', async () => {
    const events = new EventBus();
    events.recordAgentEvent('g1', { type: 'session_start', orchestrator: 'copilot', model: 'copilot:auto', skills: [], timestamp: new Date().toISOString() });
    events.recordAgentEvent('g1', { type: 'tool_start', toolName: 'edit_file', timestamp: new Date().toISOString() });
    events.recordAgentEvent('g1', { type: 'usage', usage: { inputTokens: 500, outputTokens: 200 }, timestamp: new Date().toISOString() });
    const tel = events.getTelemetry('g1');
    assert.equal(tel.agentRuns, 1);
    assert.equal(tel.toolCalls, 1);
    assert.equal(tel.inputTokens, 500);
    assert.equal(tel.outputTokens, 200);

    const runtime = new GameRuntime(events);
    const handler = createRuntimeApiHandler(runtime);
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      await handler(req, res, url);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      const skillsRes = await fetch(`${base}/api/skills`);
      assert.equal(skillsRes.status, 200);
      const skillsJson = (await skillsRes.json()) as { name: string }[];
      assert.ok(skillsJson.some((s) => s.name === 'threejs-quality'));

      const orchRes = await fetch(`${base}/api/orchestrators`);
      assert.equal(orchRes.status, 200);
      const orchJson = (await orchRes.json()) as { id: string }[];
      assert.ok(orchJson.some((o) => o.id === 'copilot'));
    } finally {
      server.close();
      runtime.dispose();
    }
  });

  it('registers and lists artifacts in ArtifactStore', () => {
    const events = new EventBus();
    const store = new ArtifactStore(events);
    const game = `__test-art-${Date.now()}`;
    const gameRoot = path.join(process.cwd(), 'workspace', game);
    fs.mkdirSync(path.join(gameRoot, 'release'), { recursive: true });
    const sample = path.join(gameRoot, 'release', 'index.html');
    fs.writeFileSync(sample, '<html></html>');
    const seen: string[] = [];
    const unsub = events.subscribe(game, (ev, data) => {
      if (ev === 'artifact') seen.push((data as { path: string }).path);
    });
    try {
      store.register(game, { kind: 'release', filePath: sample, taskId: 'qa.release', label: '发布包' });
      const list = store.listIndexed(game);
      assert.equal(list.length, 1);
      assert.equal(list[0].path, 'release/index.html');
      assert.deepEqual(seen, ['release/index.html']);
    } finally {
      unsub();
      fs.rmSync(gameRoot, { recursive: true, force: true });
    }
  });
});
