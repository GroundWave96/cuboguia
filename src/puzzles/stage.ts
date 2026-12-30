/**
 * O "palco" 3D que os cubos (NxNView) e os poliedros (PolyView) dividem: câmera, luzes,
 * reflexo suave, giro da vista e o desenho só quando algo muda.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export const UNKNOWN_HEX = '#3b4152';
export const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/**
 * Ambiente que o plástico reflete: um estúdio com uma janela de luz macia em cima à esquerda e
 * uma faixa fraca à direita. É uma imagem de 128×64 feita na hora (nada para baixar).
 */
function studio(): THREE.DataTexture {
  const w = 128, h = 64;
  const data = new Uint16Array(w * h * 4);
  const half = THREE.DataUtils.toHalfFloat;
  const soft = (x: number, a: number, b: number) => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  const box = new THREE.Vector3(-0.55, 0.72, 0.42).normalize();
  const strip = new THREE.Vector3(0.85, 0.1, 0.5).normalize();
  const d = new THREE.Vector3();
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      // mesma conta que o three.js faz para achar a direção de cada ponto da imagem
      const lat = ((y + 0.5) / h - 0.5) * Math.PI, lon = ((x + 0.5) / w - 0.5) * Math.PI * 2;
      d.set(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon));
      const v = 0.05 + 0.15 * soft(d.y, -0.2, 1) + 1.5 * soft(d.dot(box), 0.8, 0.95) + 1.2 * soft(d.dot(strip), 0.88, 0.99);
      const i = (y * w + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = half(v);
      data[i + 3] = half(1);
    }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.needsUpdate = true;
  return tex;
}

export interface StageOptions {
  /** posição inicial da câmera (o puzzle fica na origem) */
  camPos: THREE.Vector3;
  near: number;
  /** chamado a cada quadro, antes de desenhar; devolve true se algo está se mexendo */
  tick(now: number): boolean;
}

export class Stage {
  readonly element: HTMLDivElement;
  readonly canvas: HTMLCanvasElement;
  readonly root = new THREE.Group();
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;
  disposed = false;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private env: THREE.WebGLRenderTarget | null = null;
  private raf = 0;
  private ro: ResizeObserver;
  /** quadros que ainda precisam ser desenhados (algo mudou na cena) */
  private dirty = 2;
  private tween: { from: THREE.Vector3; to: THREE.Vector3; t0: number; dur: number } | null = null;
  private waiters: (() => void)[] = [];
  private raycaster = new THREE.Raycaster();

  constructor(container: HTMLElement, private o: StageOptions) {
    this.element = document.createElement('div');
    this.element.className = 'puzzle-view';
    container.appendChild(this.element);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.canvas = this.renderer.domElement;
    this.element.appendChild(this.canvas);

    this.camera = new THREE.PerspectiveCamera(32, 1, o.near, 100);
    this.camera.position.copy(o.camPos);
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.enablePan = false;
    this.controls.enableZoom = false;
    this.controls.rotateSpeed = 0.8;
    this.controls.autoRotateSpeed = 1.2;

    // as luzes andam com a câmera, como quem gira o puzzle na mão: as cores ficam iguais de
    // qualquer lado (antes, a parte de trás ficava mais escura)
    this.scene.add(this.camera, this.root);
    this.scene.add(new THREE.AmbientLight(0xffffff, 1.8));
    const key = new THREE.DirectionalLight(0xffffff, 0.8);
    key.position.set(-3, 6, 7);
    this.camera.add(key, key.target);
    this.buildEnv();

    this.canvas.addEventListener('webglcontextlost', this.onLost);
    this.canvas.addEventListener('webglcontextrestored', this.onRestored);
    document.addEventListener('visibilitychange', this.invalidate);
    window.addEventListener('pageshow', this.invalidate);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.element);
    this.resize();
    this.raf = requestAnimationFrame(this.loop);
  }

  private buildEnv() {
    this.env?.dispose();
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const src = studio();
    this.env = pmrem.fromEquirectangular(src);
    this.scene.environment = this.env.texture;
    src.dispose();
    pmrem.dispose();
  }

  // o aparelho pode tirar a placa de vídeo da página (pouca memória, app em segundo plano):
  // sem isto o puzzle voltava em branco até alguém arrastar
  private onLost = (e: Event) => e.preventDefault();
  private onRestored = () => {
    if (this.disposed) return;
    this.env = null; // o antigo se foi com o contexto
    this.buildEnv();
    this.invalidate();
  };

  /** pede um novo desenho */
  invalidate = () => {
    this.dirty = 2;
  };

  private resize() {
    const w = this.element.clientWidth || 1;
    const h = this.element.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // em telas estreitas, afasta a câmera para caber
    const fit = w / h < 1 ? 1 / Math.max(w / h, 0.55) : 1;
    this.camera.zoom = 1 / Math.min(fit, 1.6);
    this.camera.updateProjectionMatrix();
    this.invalidate();
  }

  private loop = () => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    const tween = !!this.tween;
    this.updateTween();
    const moved = this.controls.update();
    const busy = this.o.tick(performance.now());
    // com o puzzle parado, não redesenha nada (poupa bateria e processador)
    if (!(moved || tween || busy || this.dirty > 0)) return;
    if (this.dirty > 0) this.dirty--;
    this.turnEnv();
    this.renderer.render(this.scene, this.camera);
  };

  private q = new THREE.Quaternion();
  /** o reflexo acompanha a câmera, como as luzes */
  private turnEnv() {
    const e = this.scene.environmentRotation;
    e.setFromQuaternion(this.q.copy(this.camera.quaternion).invert(), 'XYZ');
    // o three.js aplica a rotação com os três ângulos invertidos
    e.set(-e.x, -e.y, -e.z);
  }

  /** o que está embaixo do ponteiro (o primeiro objeto atingido) */
  hit(e: PointerEvent, objects: THREE.Object3D[]): THREE.Intersection | undefined {
    const r = this.canvas.getBoundingClientRect();
    const v = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(v, this.camera);
    return this.raycaster.intersectObjects(objects, false)[0];
  }

  /** toque (sem arrastar) e, com o mouse, o adesivo embaixo dele */
  listen(h: { pick(e: PointerEvent): number; tap(i: number): void; hover(i: number): void; canTap(): boolean; canHover(): boolean }) {
    const el = this.canvas;
    let down: { x: number; y: number; t: number } | null = null;
    let over = -1;
    const setOver = (i: number) => {
      if (i === over) return;
      over = i;
      h.hover(i);
    };
    el.addEventListener('pointerdown', (e) => (down = { x: e.clientX, y: e.clientY, t: performance.now() }));
    el.addEventListener('pointerup', (e) => {
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 6 && performance.now() - down.t < 600 && h.canTap()) {
        const i = h.pick(e);
        if (i >= 0) h.tap(i);
      }
      down = null;
    });
    el.addEventListener('pointermove', (e) => {
      if (!h.canHover()) return;
      const i = h.pick(e);
      if (i !== over) el.style.cursor = i >= 0 ? 'pointer' : 'grab';
      setOver(i);
    });
    el.addEventListener('pointerleave', () => setOver(-1));
  }

  /** de onde a câmera vê (ou vai ver, se estiver girando) o puzzle */
  get viewPos() {
    return this.tween ? this.tween.to : this.camera.position;
  }

  /** gira a câmera suavemente até olhar da direção `dir` */
  lookFrom(dir: THREE.Vector3) {
    // se a câmera já está praticamente nessa direção, não gira (evita esperas à toa) e
    // desiste do giro que estava começando para outro lado (passos trocados depressa)
    if (this.camera.position.clone().normalize().angleTo(dir) < 0.07) {
      this.tween = null;
      return this.release();
    }
    const dist = this.camera.position.length();
    this.tween = { from: this.camera.position.clone(), to: dir.clone().normalize().multiplyScalar(dist), t0: performance.now(), dur: 650 };
  }

  /** Resolve quando a câmera termina de girar (+ uma pausa curta para o olho acompanhar). */
  settled(): Promise<void> {
    if (!this.tween) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(() => setTimeout(resolve, 180)));
  }

  private release() {
    const w = this.waiters;
    this.waiters = [];
    w.forEach((f) => f());
  }

  private updateTween() {
    const tw = this.tween;
    if (!tw) return;
    const t = Math.min(1, (performance.now() - tw.t0) / tw.dur);
    const k = easeInOut(t);
    const len = tw.from.length() + (tw.to.length() - tw.from.length()) * k;
    // arco em volta do puzzle (interpolação esférica), mesmo entre lados opostos
    const a = tw.from.clone().normalize();
    const to = tw.to.clone().normalize();
    const angle = a.angleTo(to);
    const axis = a.clone().cross(to);
    // lados exatamente opostos: qualquer eixo serviria e a conta perde a precisão (a câmera parava
    // torta); dá a volta pela lateral, em torno do eixo que aponta para cima
    if (axis.lengthSq() < 1e-6) axis.set(0, 1, 0).addScaledVector(a, -a.y);
    const q = new THREE.Quaternion().setFromAxisAngle(axis.normalize(), angle * k);
    this.camera.position.copy(a.applyQuaternion(q).multiplyScalar(len));
    this.controls.target.set(0, 0, 0);
    if (t >= 1) {
      this.camera.position.copy(tw.to);
      this.tween = null;
      this.release();
    }
  }

  resetCamera() {
    this.tween = null;
    this.release();
    this.camera.position.copy(this.o.camPos);
    this.controls.target.set(0, 0, 0);
    this.controls.update();
    this.invalidate();
  }

  dispose() {
    this.disposed = true;
    this.release();
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.canvas.removeEventListener('webglcontextlost', this.onLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored);
    document.removeEventListener('visibilitychange', this.invalidate);
    window.removeEventListener('pageshow', this.invalidate);
    this.root.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      o.geometry.dispose();
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) m.dispose();
      if (o instanceof THREE.InstancedMesh) o.dispose();
    });
    this.env?.dispose();
    this.controls.dispose();
    this.renderer.dispose();
    this.element.remove();
  }
}

// ---------------------------------------------------------------- cores e destaque

const WHITE = new THREE.Color(0xffffff);

/**
 * Cor de um adesivo no 3D. As cores são o que a pessoa compara com o puzzle na mão, então o
 * destaque nunca muda o tom: a peça em foco fica com a cor cheia e uma moldura branca, e o
 * resto só escurece um pouco.
 */
export function stickerColor(out: THREE.Color, hex: string | undefined, s: { dimmed: boolean; hovered: boolean }): THREE.Color {
  out.set(hex ?? UNKNOWN_HEX);
  if (s.dimmed) out.multiplyScalar(DIM);
  if (s.hovered) out.lerp(WHITE, 0.14);
  return out;
}
/** quanto da luz fica nos adesivos fora do foco */
export const DIM = 0.7;

export const frameMaterial = () => new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true });
/** a moldura "respira" devagar */
export const framePulse = (now: number) => 0.72 + 0.28 * Math.sin((now / 1000) * 4.5);

class Loop extends THREE.Curve<THREE.Vector3> {
  constructor(private pts: THREE.Vector3[]) {
    super();
  }
  getPoint(t: number, target = new THREE.Vector3()) {
    const n = this.pts.length;
    const x = (t % 1) * n;
    const i = Math.floor(x) % n;
    return target.copy(this.pts[i]).lerp(this.pts[(i + 1) % n], x - Math.floor(x));
  }
}

/** moldura (um fio arredondado) em volta de um adesivo, dado o contorno fechado dele */
export function frameGeometry(outline: THREE.Vector3[], radius: number): THREE.BufferGeometry {
  return new THREE.TubeGeometry(new Loop(outline), Math.max(48, outline.length * 2), radius, 6, true);
}

/** contorno de uma superfície feita de polígonos: as arestas que só um deles usa, em ordem */
export function outlineOf(polys: [number, number, number][][]): THREE.Vector3[] {
  const key = (p: number[]) => p.map((x) => Math.round(x * 1e4)).join(',');
  const pos = new Map<string, THREE.Vector3>();
  const edges = new Map<string, [string, string]>();
  for (const f of polys)
    f.forEach((p, i) => {
      const a = key(p), b = key(f[(i + 1) % f.length]);
      pos.set(a, new THREE.Vector3(...p));
      if (a === b) return;
      if (!edges.delete(`${b}|${a}`)) edges.set(`${a}|${b}`, [a, b]);
    });
  const next = new Map([...edges.values()]);
  let best: string[] = [];
  while (next.size) {
    const start = next.keys().next().value as string;
    const loop: string[] = [];
    for (let k: string | undefined = start; k !== undefined && next.has(k); ) {
      loop.push(k);
      const n: string = next.get(k)!;
      next.delete(k);
      k = n;
    }
    if (loop.length > best.length) best = loop;
  }
  return best.map((k) => pos.get(k)!);
}
