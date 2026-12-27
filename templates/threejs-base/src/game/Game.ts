import * as THREE from 'three';
import { CameraRig } from '../engine/CameraRig';
import type { Engine } from '../engine/Engine';
import { Guide } from '../engine/Guide';
import { buildLevel, markers, resolveCircle, spawn, vec3 } from '../engine/Level';
import { surfaceMaterial } from '../engine/Materials';
import { createUI, type Counter, type GameUI } from '../engine/UI';

const MOVE_SPEED = 6;
const PLAYER_RADIUS = 0.5;
const PICKUP_RADIUS = 1.2;

/**
 * 模板示例：WASD 移动收集金币。agent 会按设计文档改写 src/game/ 下的代码。
 * - 关卡（地面、障碍、出生点、金币、区域、文字牌、路线）来自 src/generated/level.json；
 * - 相机由 CameraRig 同步渲染第一/第三人称；
 * - UI 用 createUI()（状态、任务追踪、提示），引导用 Guide（名字标签、目标光柱与方向箭头、区域横幅、地面路线）。
 */
export class Game {
  private readonly engine: Engine;
  private readonly player = new THREE.Group();
  private readonly coins: THREE.Mesh[] = [];
  private rig!: CameraRig;
  private ui!: GameUI;
  private guide!: Guide;
  private coinCounter!: Counter;
  private yaw = 0;
  private score = 0;
  private total = 0;
  private won = false;

  constructor(engine: Engine) {
    this.engine = engine;
    // 程序化角色：身体 + 头 + 背包，比单个胶囊更有体积感
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.42, 0.9, 6, 16).translate(0, 0.9, 0), surfaceMaterial('fabric', { color: '#e5673c' }));
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.3, 24, 16).translate(0, 1.75, 0), surfaceMaterial('plastic', { color: '#f2d3b3' }));
    const pack = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.55, 0.25).translate(0, 1.05, 0.38), surfaceMaterial('fabric', { color: '#3a4a5c' }));
    for (const m of [body, head, pack]) m.castShadow = true;
    this.player.add(body, head, pack);
  }

  async init(): Promise<void> {
    const { scene } = this.engine;
    const built = await buildLevel(scene, this.engine);

    const start = spawn();
    this.player.position.copy(start.position);
    this.yaw = start.yaw;
    scene.add(this.player);

    this.rig = new CameraRig(this.engine, { distance: 9, height: 5.5, lookHeight: 1.5 });
    this.rig.hideFromFirstPerson(this.player);

    const coinGeo = new THREE.CylinderGeometry(0.5, 0.5, 0.12, 32).rotateX(Math.PI / 2);
    const coinMat = new THREE.MeshStandardMaterial({ color: 0xffc83d, metalness: 1, roughness: 0.25, emissive: 0x6b4a00, emissiveIntensity: 0.6 });
    for (const m of markers('coin')) {
      const coin = new THREE.Mesh(coinGeo, coinMat);
      coin.position.copy(vec3(m.position));
      coin.userData.baseY = coin.position.y;
      coin.castShadow = true;
      scene.add(coin);
      this.coins.push(coin);
    }
    this.total = this.coins.length;

    this.ui = createUI();
    this.coinCounter = this.ui.counter('coins', { icon: '🪙', label: '金币' });
    this.coinCounter.set(0, this.total);
    this.ui.objective('收集金币', [`收集全部 ${this.total} 枚金币`, '前往北边的瞭望塔']);
    this.ui.controls([
      ['WASD', '移动'],
      ['V', '切换视角'],
      ['C', '分屏/画中画'],
    ]);

    this.guide = new Guide(this.engine, this.rig, { occluders: built.root, ui: this.ui });
    this.guide.autoFromLevel();
    this.updateObjective();

    this.rig.follow(this.player.position, this.yaw, 0, { thirdYaw: 0 });
  }

  update(dt: number, elapsed: number): void {
    const { input, scene } = this.engine;

    const move = new THREE.Vector3(input.axis(['KeyA', 'ArrowLeft'], ['KeyD', 'ArrowRight']), 0, input.axis(['KeyW', 'ArrowUp'], ['KeyS', 'ArrowDown']));
    if (move.lengthSq() > 0) {
      move.normalize().multiplyScalar(MOVE_SPEED * dt);
      this.player.position.add(move);
      resolveCircle(this.player.position, PLAYER_RADIUS);
      // yaw=0 面朝 -Z：朝移动方向平滑转身
      const target = Math.atan2(-move.x, -move.z);
      const diff = Math.atan2(Math.sin(target - this.yaw), Math.cos(target - this.yaw));
      this.yaw += diff * (1 - Math.exp(-10 * dt));
      this.player.rotation.y = this.yaw;
    }

    for (let i = this.coins.length - 1; i >= 0; i--) {
      const coin = this.coins[i];
      coin.rotation.y = elapsed * 2;
      coin.position.y = coin.userData.baseY + Math.sin(elapsed * 3 + i) * 0.15;
      const dx = coin.position.x - this.player.position.x;
      const dz = coin.position.z - this.player.position.z;
      if (dx * dx + dz * dz < PICKUP_RADIUS * PICKUP_RADIUS) {
        scene.remove(coin);
        this.coins.splice(i, 1);
        this.score++;
        this.coinCounter.set(this.score, this.total);
        this.ui.toast(`+1 金币（${this.score}/${this.total}）`, 'primary', 1200);
        this.updateObjective();
      }
    }

    if (!this.won && this.total > 0 && this.coins.length === 0) {
      this.won = true;
      this.ui.completeStep(0);
    }

    // 演示用固定方位的追尾相机（thirdYaw=0），第一人称跟随角色朝向
    this.rig.follow(this.player.position, this.yaw, dt, { thirdYaw: 0 });
    this.guide.update(dt, this.player.position);
  }

  /** 目标始终指向最近的金币；收集完后指向瞭望塔并显示地面路线 */
  private updateObjective() {
    let nearest: THREE.Mesh | null = null;
    for (const c of this.coins) if (!nearest || c.position.distanceToSquared(this.player.position) < nearest.position.distanceToSquared(this.player.position)) nearest = c;
    if (nearest) this.guide.setObjective(`金币 ${this.score + 1}/${this.total}`, nearest);
    else {
      this.guide.setObjective('瞭望塔', vec3([0, 0, -22]));
      this.guide.showRoute('main');
    }
  }

  getState() {
    const p = this.player.position;
    return {
      player: { x: round(p.x), y: round(p.y), z: round(p.z), yaw: round(this.yaw) },
      score: this.score,
      coinsLeft: this.coins.length,
      won: this.won,
      view: this.rig ? this.rig.state() : { main: 'third', mode: 'single' },
      guide: this.guide ? this.guide.state() : null,
      ui: this.ui ? this.ui.state() : null,
    };
  }
}

const round = (v: number) => Math.round(v * 100) / 100;
