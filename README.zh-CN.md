<p align="right"><a href="README.md">English</a> · <strong>简体中文</strong></p>

<p align="center"><img src="docs/media/3dgamefoundry.svg" width="104" alt="3DGameFoundry"></p>
<h1 align="center">3DGameFoundry</h1>
<p align="center"><strong>从一句玩法描述或一份策划稿开始，做一个能在浏览器里玩的 Three.js 游戏。</strong></p>
<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#做第一个游戏">做第一个游戏</a> ·
  <a href="#项目架构">项目架构</a> ·
  <a href="#命令与配置">命令与配置</a> ·
  <a href="#使用许可">非商业许可</a>
</p>

<img src="docs/media/pipeline-zh.webp" width="100%" alt="策划稿编译成任务图，美术、场景与代码按依赖推进，经过试玩和验收后发布网页游戏。">

你来定游戏规则。3DGameFoundry 把规则写成可以修改的制作计划，搭关卡、写玩法，再打开浏览器试玩。游戏源码、美术素材、测试记录和能独立部署的静态网站，都留在你的项目目录里。

## 快速开始

准备好 **Node.js 22 或更高版本**和 npm，在仓库根目录运行：

```sh
npm ci
npm run setup
npm run selftest
```

`setup` 为 Playwright 安装 Chromium。`selftest` 用[自带的小游戏](templates/threejs-base)检查移动、拾取金币和切换视角，**不调用模型，也不需要 API Key**。结束后，终端会打印 `runs/` 下的截图目录。

<img src="docs/media/playtest.webp" width="100%" alt="模板实机截图：左侧是背着背包的角色，右侧是角色眼中的广场和瞭望塔。">
<p align="center"><sub>同一座广场，同一帧画面。左边是第三人称，右边是角色看到的世界。</sub></p>

想自己跑一圈，执行 `npm exec -- vite templates/threejs-base`，打开终端里的网址。用 <kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> 移动，按 <kbd>V</kbd> 切换第一、第三人称，按 <kbd>C</kbd> 切换单画面、画中画和分屏。

## 做第一个游戏

> 捡齐广场上的八枚金币，在钟声响起前赶到瞭望塔。每捡一枚，多给三秒。

将 [`.env.example`](.env.example) 复制为 `.env`。把 `PLANNER_MODEL` 和 `CODER_MODEL` 换成你能使用的模型，填好相应凭据。`CRITIC_MODEL` 需要支持看图，暂时不用就设为 `none`。美术服务可以先留空。

```sh
npm run doctor
npm run ui
```

打开 [localhost:5280](http://localhost:5280)，粘贴上面的玩法，或上传已有的策划稿。第一次建议勾选**先只做策划**。先看俯视图上八枚金币的位置，再看策划稿给了玩家多少时间。路线太绕、时间太紧，都可以在网页里直接改。

**习惯用命令行的话**，从这条命令开始：

```sh
npm run create -- "捡齐广场上的八枚金币，在钟声响起前赶到瞭望塔。每捡一枚，多给三秒。" --name bell-run --only-plan
```

在 `workspace/bell-run/` 里打开策划稿 `design/GDD.md` 和制作计划 `PRODUCTION.md`。如果手改了策划稿，先执行 `npm run agent -- replan bell-run`，再继续制作和试玩：

```sh
npm run resume -- bell-run
npm run play -- bell-run
```

要是跑到最后总能剩下十几秒，可以只改一条规则，再试一局：

```sh
npm run improve -- bell-run "只有前四枚金币能加时。站在广场上也要听得见最后一声钟响。"
```

已有完整策划稿时，**用下面这条命令替代前面的创建命令**：`npm run create -- --gdd design.md --name bell-run --only-plan`。原稿会保存在 `design/SOURCE.md`。

## 项目架构

<a href="docs/media/architecture.webp"><img src="docs/media/architecture.webp" width="100%" alt="网页端通过 GameRuntime 接入，命令行直接调用制作流程。DAG 调度器协调美术、场景和编码任务，经过发布验收后输出 Three.js 网页游戏。"></a>

[网页端](ui)通过 [REST](src/runtime/server.ts) 向 [GameRuntime](src/runtime/runtime.ts) 提交操作，再通过 SSE 接收任务进度、日志和模型用量。[命令行](src/cli.ts)直接调用同一套[制作流程](src/harness/index.ts)，不用先启动网页服务。

| 阶段 | 具体工作 | 在哪里看 |
| :--- | :--- | :--- |
| [策划](src/harness/preproduction.ts) | 六个角色分别制定玩法、美术设定、资产清单、场景设计、关卡布局和技术计划。 | `design/` |
| [任务编排](src/harness/compile.ts) | 编译器把设计文档拆成有依赖关系的任务。[调度器](src/harness/scheduler.ts)可以先用几何体占位，让玩法开发和美术制作同时进行。 | `PRODUCTION.md` |
| [美术](src/harness/art.ts)与[场景](src/harness/scene.ts) | 美术和代码用同一套资产 ID。Blender 读取游戏使用的关卡布局，摆放物体、烘焙光照并渲染预览。 | `art-src/`、`src/generated/` |
| [编码](src/harness/code.ts) | 按里程碑逐步实现玩法。[HarnessBuilder](src/orchestrator/builder.ts) 加载技能，选用内置工具循环、Cursor 或 GitHub Copilot。 | `src/game/`、`public/assets/` |
| [发布](src/harness/qa.ts) | [浏览器测试](src/verify/verifier.ts)模拟按键，检查游戏状态、截图和控制台错误。发布时记录性能预算和资产来源。 | `QA-REPORT.md`、`CREDITS.md` |

比如，怎么知道金币真的捡到了？测试会按住方向键，让角色走向金币，再通过[游戏测试接口](templates/threejs-base/src/engine/TestHooks.ts)读取 `score`。哪怕画面里的金币消失了，只要分数没涨，测试就过不了。

**发布游戏。** 在 `workspace/bell-run/` 中核对 QA 结果和资产许可，再把 `release/` 里的内容部署到静态站点。游戏源码和仓库共用 `node_modules`，发布后的网站不需要 Node.js。

## 命令与配置

<details>
<summary><strong>查看进度、修改策划与重做任务</strong></summary>

| 命令 | 用途 |
| :--- | :--- |
| `npm run list` | 列出本地游戏和制作进度。 |
| `npm run status -- bell-run` | 查看任务 ID、评分和备注。 |
| `npm run agent -- revise bell-run level "把最后一枚金币移到塔下" --cascade` | 修订关卡布局，同时更新下游设计文档。 |
| `npm run agent -- replan bell-run all` | 重读策划稿并重新编排任务。也可以指定 `gdd`、`art`、`assets`、`scenes`、`level` 或 `tech`。 |
| `npm run agent -- scene-concept bell-run <场景ID> "抬高镜头"` | 调整场景概念图。用 `--use <版本号>` 切回历史版本。 |
| `npm run agent -- redo bell-run "art.hero.*"` | 重置匹配的任务和下游任务。把 `hero` 换成实际资产 ID，再执行 `resume`。 |
| `npm run resume -- bell-run --lanes art,scene` | 只跑指定的生产线，可选 `art`、`scene`、`code`、`qa`。 |
| `npm run verify -- bell-run --milestone release` | 只验证，不改游戏代码。 |

`--max-rounds 6` 允许每个里程碑最多修复六轮。`--keep-going` 让不受失败影响的任务继续执行。用 `npm run ui -- --port 5281` 可以更换网页端口。

进度保存在 `workspace/<name>/.agent/state.json`，日志和验证截图放在 `runs/<name>/`。重新策划会保留已完成的任务；需要重做时用 `redo` 明确指定。

</details>

<details>
<summary><strong>模型、编码工具与技能</strong></summary>

各角色按 `provider:model` 配置。如果本机已登录 Copilot CLI，可以这样写：

```dotenv
PLANNER_MODEL=copilot:auto
CODER_MODEL=copilot:auto
CRITIC_MODEL=none
```

[Copilot 适配器](src/orchestrator/adapters/copilot.ts)优先使用 `@github/copilot-sdk`，未安装时改用本机 CLI。使用 [Cursor](src/orchestrator/adapters/cursor.ts) 时，设置 `CODER_MODEL=cursor:<模型名>` 和 `CURSOR_API_KEY`。还支持 Anthropic、OpenAI、DeepSeek、通义千问、Kimi、智谱、OpenRouter 和兼容 OpenAI 的接口，详见 [`.env.example`](.env.example)。

用 `CODER_ORCHESTRATOR` 或 `--orchestrator` 可以手动指定 `builtin`、`cursor`、`copilot`。要给编码助手补充项目规范，新建 `skills/<name>/SKILL.md`，用 `--skills <name>` 或 `AGENT_SKILLS` 启用。`workspace/<game>/skills/` 下的同名文件优先。技能只提供说明，不会注册新工具或生产任务。

运行 `npm run agent -- skills` 查看技能。开发时可参考 [Three.js 技能示例](skills/threejs-quality/SKILL.md)、[适配器接口](src/orchestrator/types.ts)和[架构测试](test/architecture.test.ts)。

</details>

<details>
<summary><strong>美术服务、本地资源与画面检查</strong></summary>

| 可选工具 | 用途 | 不配置时 |
| :--- | :--- | :--- |
| Seedream | 概念图、贴图、天空和界面素材 | 使用资源库或程序化材质，用几何体占位 |
| Tripo 或混元 3D | 参考图转模型 | 使用资源库模型或程序化造型 |
| Real-ESRGAN 或 Seedream | 局部超分 | 本地缩放和锐化 |
| Blender 4.2+ | 整理模型、搭建场景、烘焙环境光遮蔽和渲染全景 | 引擎根据 `level.json` 搭建灰盒关卡 |
| Nukxon VR Exporter | 导出 VR 漫游 | 已安装 Blender 时，保留 `art-src/level/vr/level_vr.blend` 供手动导出 |

`npm run assets -- index` 索引 `assets/library/`，`npm run assets -- sync` 同步 Poly Haven 目录。用 `npm run assets -- search stone` 搜索，再用 `npm run assets -- import bell-run <资源ID>` 导入。发布前请到原始来源核对许可。

`CRITIC_MODEL=none` 关闭模型视觉评审。`CRITIC_BLOCKING=0` 保留评审，但低分不阻止发布。`VISUAL_GATE=0` 单独控制曝光、画面细节等自动检查，让它们只提示、不拦截。

</details>

## 使用许可

3DGameFoundry 采用 [PolyForm Noncommercial License 1.0.0](LICENSE) 公开源码。你可以在许可允许的范围内使用、修改和再分发本软件。超出许可范围的商业使用须另行获得权利人授权。

分享原版或修改版时，请附上许可全文或链接，并保留许可要求的声明。第三方依赖、模型和素材仍适用各自的条款。
