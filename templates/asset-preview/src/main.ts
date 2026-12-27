import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

// 资产审查用的标准化"灯箱"：中性环境光 + 主光 + 地面网格，按包围盒自动取景。
// ?mode=model 加载 /model.glb；?mode=material 用 /color.png /normal.png /roughness.png 渲染材质球与平铺地面。

interface PreviewApi {
  ready: boolean;
  error: string | null;
  setView: (azimuthDeg: number, elevationDeg: number) => void;
}

declare global {
  interface Window {
    __preview: PreviewApi;
  }
}

const api: PreviewApi = { ready: false, error: null, setView: () => {} };
window.__preview = api;

const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.shadowMap.enabled = true;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x2a2d33);
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;

const key = new THREE.DirectionalLight(0xffffff, 1.6);
key.position.set(3, 6, 4);
key.castShadow = true;
scene.add(key);

const camera = new THREE.PerspectiveCamera(35, window.innerWidth / window.innerHeight, 0.01, 1000);
const target = new THREE.Vector3();
let radius = 3;

api.setView = (az, el) => {
  const a = THREE.MathUtils.degToRad(az);
  const e = THREE.MathUtils.degToRad(el);
  camera.position.set(
    target.x + radius * Math.cos(e) * Math.sin(a),
    target.y + radius * Math.sin(e),
    target.z + radius * Math.cos(e) * Math.cos(a),
  );
  camera.lookAt(target);
  renderer.render(scene, camera);
};

function frame(obj: THREE.Object3D) {
  obj.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(obj, true);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z) || 1;
  target.copy(center);
  radius = (maxDim / 2 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) * 1.5;
  camera.near = radius / 100;
  camera.far = radius * 100;
  camera.updateProjectionMatrix();

  const grid = new THREE.GridHelper(maxDim * 3, 12, 0x666a73, 0x41444b);
  grid.position.y = box.min.y;
  scene.add(grid);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(maxDim * 3, maxDim * 3), new THREE.ShadowMaterial({ opacity: 0.35 }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = box.min.y + maxDim * 0.001;
  ground.receiveShadow = true;
  scene.add(ground);
  const s = key.shadow.camera;
  Object.assign(s, { left: -maxDim * 2, right: maxDim * 2, top: maxDim * 2, bottom: -maxDim * 2, near: 0.01, far: maxDim * 20 });
  key.position.copy(center).add(new THREE.Vector3(maxDim * 2, maxDim * 4, maxDim * 3));
  key.target.position.copy(center);
  scene.add(key.target);
  s.updateProjectionMatrix();
}

async function loadModel() {
  const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).loadAsync('/model.glb');
  gltf.scene.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) {
      o.castShadow = true;
      o.receiveShadow = true;
    }
  });
  scene.add(gltf.scene);
  frame(gltf.scene);
}

async function loadMaterial() {
  const loader = new THREE.TextureLoader();
  const tryLoad = async (url: string) => {
    try {
      return await loader.loadAsync(url);
    } catch {
      return null;
    }
  };
  const [color, normal, rough] = await Promise.all([tryLoad('/color.png'), tryLoad('/normal.png'), tryLoad('/roughness.png')]);
  if (!color) throw new Error('缺少 color.png');
  color.colorSpace = THREE.SRGBColorSpace;
  const mk = (repeat: number) => {
    const clone = (t: THREE.Texture | null) => {
      if (!t) return null;
      const c = t.clone();
      c.wrapS = c.wrapT = THREE.RepeatWrapping;
      c.repeat.set(repeat, repeat);
      c.needsUpdate = true;
      return c;
    };
    return new THREE.MeshStandardMaterial({ map: clone(color), normalMap: clone(normal), roughnessMap: clone(rough), roughness: 1 });
  };
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(6, 6), mk(3));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  const ball = new THREE.Mesh(new THREE.SphereGeometry(0.8, 64, 32), mk(2));
  ball.position.y = 0.8;
  ball.castShadow = true;
  scene.add(floor, ball);
  target.set(0, 0.5, 0);
  radius = 5;
  key.position.set(3, 6, 4);
}

const mode = new URLSearchParams(location.search).get('mode') ?? 'model';
(mode === 'material' ? loadMaterial() : loadModel())
  .then(() => {
    api.setView(30, 20);
    api.ready = true;
  })
  .catch((e) => {
    api.error = e instanceof Error ? e.message : String(e);
  });
