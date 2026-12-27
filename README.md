<p align="right"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center"><img src="docs/media/3dgamefoundry.svg" width="104" alt="3DGameFoundry"></p>
<h1 align="center">3DGameFoundry</h1>
<p align="center"><strong>Build a Three.js game from a sketch of the rules or a full design document.</strong></p>
<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#your-first-game">Your first game</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#reference">Reference</a> ·
  <a href="#license">Noncommercial license</a>
</p>

<img src="docs/media/pipeline-en.webp" width="100%" alt="A game design becomes a task graph. Art, scene assembly and code feed into playtests and a static web build.">

You decide how the game should play. 3DGameFoundry writes a plan you can edit, builds the level and gameplay, then runs the game in a browser to check the result. You get the TypeScript source, assets, test results and a static site you can host yourself.

## Quick start

From the repository root, with **Node.js 22+** and npm:

```sh
npm ci
npm run setup
npm run selftest
```

`setup` installs Chromium for Playwright. `selftest` runs the [bundled game](templates/threejs-base) without a model or API key. It checks movement, coin collection and camera switching, then prints the screenshot directory under `runs/`.

<img src="docs/media/playtest.webp" width="100%" alt="The bundled coin hunt at spawn. The left camera follows the player; the right looks toward the same watchtower through the player's eyes.">
<p align="center"><sub>One plaza, two cameras. The template renders both views of the same frame.</sub></p>

To play the template yourself, run `npm exec -- vite templates/threejs-base` and open the printed URL. Use <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> to move, <kbd>V</kbd> to switch cameras and <kbd>C</kbd> to cycle through single view, picture-in-picture and split screen.

## Your first game

> Collect eight coins in the plaza. Reach the watchtower before the bell rings. Each coin buys you three more seconds.

Copy [`.env.example`](.env.example) to `.env`. Set `PLANNER_MODEL` and `CODER_MODEL` to models you can access, with the corresponding credentials. Choose a vision model for `CRITIC_MODEL` or set it to `none`. You can leave the art services blank.

```sh
npm run doctor
npm run ui
```

Open [localhost:5280](http://localhost:5280). The web interface is in Chinese. Paste the idea above or upload a design document. Leave **先只做策划** (plan only) checked. Before you start production, check the coin positions on the map and the time limit in the rules. You can edit both in the browser.

**Prefer the terminal?** The same workflow starts here:

```sh
npm run create -- "Collect eight coins in the plaza. Reach the watchtower before the bell. Each coin adds three seconds." --name bell-run --only-plan
```

Read `workspace/bell-run/design/GDD.md` and `PRODUCTION.md`. If you edit the GDD on disk, run `npm run agent -- replan bell-run` before continuing.

```sh
npm run resume -- bell-run
npm run play -- bell-run
```

If the last stretch feels too easy, change one rule and play again:

```sh
npm run improve -- bell-run "Only the first four coins add time. Make the final bell audible from the plaza."
```

Already have a design? Start with `npm run create -- --gdd design.md --name bell-run --only-plan` **instead of** the prompt. The original goes into `design/SOURCE.md`.

## Architecture

<a href="docs/media/architecture.webp"><img src="docs/media/architecture.webp" width="100%" alt="The web UI connects through GameRuntime while the CLI calls the production harness directly. The DAG scheduler coordinates art, scene and code tasks before release QA and the Three.js build."></a>

The [web UI](ui) sends requests to [GameRuntime](src/runtime/runtime.ts) over [REST](src/runtime/server.ts) and receives progress, logs and usage through server-sent events. The [CLI](src/cli.ts) calls the same [production functions](src/harness/index.ts) directly. Neither route requires a separate job server.

| Stage | What happens | Where to look |
| :--- | :--- | :--- |
| [Design](src/harness/preproduction.ts) | Six roles work out the rules, art direction, assets, scenes, level layout and technical milestones. | `design/` |
| [Scheduling](src/harness/compile.ts) | The compiler turns the design into a dependency graph. The [scheduler](src/harness/scheduler.ts) can start gameplay with placeholder geometry while the art is in progress. | `PRODUCTION.md` |
| [Art](src/harness/art.ts) & [scenes](src/harness/scene.ts) | Artists and code share asset IDs. Blender uses the same level layout as the game for placement, baking and previews. | `art-src/`, `src/generated/` |
| [Code](src/harness/code.ts) | Each milestone builds on the last. [HarnessBuilder](src/orchestrator/builder.ts) loads skills and selects the built-in tool loop, Cursor or GitHub Copilot. | `src/game/`, `public/assets/` |
| [Release](src/harness/qa.ts) | [Browser tests](src/verify/verifier.ts) replay inputs and inspect game state, screenshots and console errors. QA records performance budgets and asset sources. | `QA-REPORT.md`, `CREDITS.md` |

For example, a coin pickup test holds a movement key and checks that `score` increased through the [game's test hooks](templates/threejs-base/src/engine/TestHooks.ts). A screenshot alone can't tell you whether the counter changed.

**Publishing.** Check the QA result and asset licenses in `workspace/bell-run/`, then serve the contents of `release/` from a static host. The source project shares the repository's `node_modules`; the built site doesn't need Node.js.

## Reference

<details>
<summary><strong>Running, revising and retrying tasks</strong></summary>

| Command | Purpose |
| :--- | :--- |
| `npm run list` | List local games and progress. |
| `npm run status -- bell-run` | Inspect task IDs, scores and notes. |
| `npm run agent -- revise bell-run level "Move the last coin to the tower" --cascade` | Revise the layout and regenerate downstream design documents. |
| `npm run agent -- replan bell-run all` | Reread the GDD and rebuild the plan. Use `gdd`, `art`, `assets`, `scenes`, `level` or `tech` for a specific stage. |
| `npm run agent -- scene-concept bell-run <scene-id> "Raise the camera"` | Revise a scene concept. Use `--use <version>` to restore a version. |
| `npm run agent -- redo bell-run "art.hero.*"` | Reset matching tasks and their dependents. Substitute an actual asset ID, then run `resume`. |
| `npm run resume -- bell-run --lanes art,scene` | Run only the selected lanes: `art`, `scene`, `code`, `qa`. |
| `npm run verify -- bell-run --milestone release` | Rerun checks without rewriting game code. |

`--max-rounds 6` allows six repair rounds per milestone. `--keep-going` lets unrelated tasks continue after a failure. Run `npm run ui -- --port 5281` to change the web port.

Progress lives in `workspace/<name>/.agent/state.json`. Look in `runs/<name>/` for logs and test captures. Replanning preserves completed tasks; use `redo` to invalidate them explicitly.

</details>

<details>
<summary><strong>Models, coding agents and skills</strong></summary>

Use `provider:model` for each role. An example for a signed-in Copilot CLI:

```dotenv
PLANNER_MODEL=copilot:auto
CODER_MODEL=copilot:auto
CRITIC_MODEL=none
```

The [Copilot adapter](src/orchestrator/adapters/copilot.ts) prefers `@github/copilot-sdk` and falls back to the local CLI. For [Cursor](src/orchestrator/adapters/cursor.ts), set `CODER_MODEL=cursor:<model>` and `CURSOR_API_KEY`. Other providers include Anthropic, OpenAI, DeepSeek, Qwen, Kimi, Zhipu, OpenRouter and OpenAI-compatible endpoints. See [`.env.example`](.env.example) for credentials and model options.

`CODER_ORCHESTRATOR` or `--orchestrator` overrides automatic selection (`builtin`, `cursor`, `copilot`). To add coding instructions, create `skills/<name>/SKILL.md` and pass `--skills <name>` or set `AGENT_SKILLS`. A matching file under `workspace/<game>/skills/` takes precedence. Skills supply instructions, not new tools or task types.

Run `npm run agent -- skills` to list skills. See the [Three.js example](skills/threejs-quality/SKILL.md), [adapter interface](src/orchestrator/types.ts) and [architecture tests](test/architecture.test.ts).

</details>

<details>
<summary><strong>Art services, local assets and quality checks</strong></summary>

| Optional tools | What they add | Without them |
| :--- | :--- | :--- |
| Seedream | Concept art, textures, skies and UI images | Library or procedural materials, placeholder geometry |
| Tripo or Hunyuan3D | Models from reference images | Library models or procedural shapes |
| Real-ESRGAN or Seedream | Detail enhancement | Local resizing and sharpening |
| Blender 4.2+ | Mesh cleanup, scene assembly, ambient occlusion and panoramas | The engine builds a blockout from `level.json` |
| Nukxon VR Exporter | VR tour export | With Blender, keep `art-src/level/vr/level_vr.blend` for manual export |

Use `npm run assets -- index` for `assets/library/`, `npm run assets -- sync` for the Poly Haven catalog, then `npm run assets -- search stone` and `npm run assets -- import bell-run <id>`. Check the original licenses before distributing assets.

`CRITIC_MODEL=none` disables model-based visual review. `CRITIC_BLOCKING=0` keeps the review but makes low scores advisory. `VISUAL_GATE=0` separately makes automated exposure and scene-detail checks advisory.

</details>

## License

3DGameFoundry is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE). You may use, modify and redistribute the software for purposes permitted by the license. Commercial use outside those permissions requires separate authorization from the rights holders.

When sharing copies or modifications, include the license or its URL and retain all required notices. Third-party dependencies, models and assets remain subject to their own terms.
