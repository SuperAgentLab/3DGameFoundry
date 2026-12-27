import { Engine } from './engine/Engine';
import { exposeTestHooks, markReady } from './engine/TestHooks';
import { Game } from './game/Game';

async function main() {
  const container = document.getElementById('app')!;
  const engine = new Engine(container);
  const game = new Game(engine);

  exposeTestHooks(() => game.getState());
  await game.init();
  engine.start((dt, elapsed) => game.update(dt, elapsed));
  markReady();
}

main().catch((err) => {
  console.error(err);
  const hud = document.getElementById('hud');
  if (hud) hud.textContent = `启动失败：${err instanceof Error ? err.message : String(err)}`;
});
