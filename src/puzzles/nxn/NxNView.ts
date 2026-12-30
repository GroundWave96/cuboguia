import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import type { PuzzleState, PuzzleView } from '../../core/types';
import { FACE_FRAME, NxNGeometry, layerHit, parseMove } from './geometry';
import { MoveArrow, arrowFor } from '../movearrow';
import { Stage, easeInOut, frameGeometry, frameMaterial, framePulse, stickerColor } from '../stage';

function roundedSquare(size: number, radius: number): THREE.Shape {
  const s = size / 2;
  const r = radius;
  const shape = new THREE.Shape();
  shape.moveTo(-s + r, -s);
  shape.lineTo(s - r, -s);
  shape.quadraticCurveTo(s, -s, s, -s + r);
  shape.lineTo(s, s - r);
  shape.quadraticCurveTo(s, s, s - r, s);
  shape.lineTo(-s + r, s);
  shape.quadraticCurveTo(-s, s, -s, s - r);
  shape.lineTo(-s, -s + r);
  shape.quadraticCurveTo(-s, -s, -s + r, -s);
  return shape;
}

type P3 = [number, number, number];

/**
 * Renderizador 3D de qualquer cubo NxN, com pintura por clique e animação de movimentos.
 *
 * As peças são desenhadas de uma vez só (uma malha repetida para os corpos, outra para os
 * adesivos): o 7x7 pede 3 desenhos por quadro em vez de mais de 500.
 */
export class NxNView implements PuzzleView {
  readonly element: HTMLDivElement;
  private stage: Stage;
  private bodies: THREE.InstancedMesh;
  private stickers: THREE.InstancedMesh;
  private frames: THREE.InstancedMesh;
  /** posição de cada peça (em meias unidades) e de cada adesivo na forma parada */
  private bodyPos: P3[] = [];
  private bodyHome: THREE.Matrix4[] = [];
  private stickerHome: THREE.Matrix4[] = [];
  private state: PuzzleState;
  private highlight = new Set<number>();
  private clickCb: ((i: number) => void) | null = null;
  private interactive = false;
  private queue: Promise<void> = Promise.resolve();
  private hovered = -1;
  private readonly defaultCamPos: THREE.Vector3;
  private arrow = new MoveArrow();
  private hintMove: string | null = null;

  constructor(
    container: HTMLElement,
    private geo: NxNGeometry,
    private palette: Record<string, string>,
  ) {
    this.state = geo.solved();
    const n = geo.n;
    // distância proporcional ao tamanho, com folga para cubos pequenos (2x2)
    this.defaultCamPos = new THREE.Vector3(4.6, 4.2, 6.6).multiplyScalar(n <= 3 ? (n + 1.5) / 4.5 : n / 3);
    this.stage = new Stage(container, { camPos: this.defaultCamPos, near: 0.1, tick: (now) => this.tick(now) });
    this.element = this.stage.element;

    // ---- peças
    const seen = new Set<string>();
    for (const s of geo.stickers) {
      const k = s.cubie2.join(',');
      if (!seen.has(k)) {
        seen.add(k);
        this.bodyPos.push(s.cubie2);
        this.bodyHome.push(new THREE.Matrix4().makeTranslation(s.cubie2[0] / 2, s.cubie2[1] / 2, s.cubie2[2] / 2));
      }
      const nv = new THREE.Vector3(...s.normal);
      const pos = new THREE.Vector3(...s.cubie2).multiplyScalar(0.5).addScaledVector(nv, 0.488);
      const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), nv);
      this.stickerHome[s.index] = new THREE.Matrix4().compose(pos, quat, new THREE.Vector3(1, 1, 1));
    }
    const shape = roundedSquare(0.84, 0.13);
    const outline = shape.getPoints(6).slice(0, -1).map((p) => new THREE.Vector3(p.x, p.y, 0.004));
    const make = (g: THREE.BufferGeometry, m: THREE.Material, count: number) => {
      const mesh = new THREE.InstancedMesh(g, m, count);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      // sempre na tela, e uma esfera fixa que serve também com uma camada no meio do giro
      mesh.frustumCulled = false;
      mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(), n);
      this.stage.root.add(mesh);
      return mesh;
    };
    this.bodies = make(new RoundedBoxGeometry(0.97, 0.97, 0.97, 3, 0.1), new THREE.MeshStandardMaterial({ color: 0x14161c, roughness: 0.55 }), this.bodyPos.length);
    this.stickers = make(new THREE.ShapeGeometry(shape, 6), new THREE.MeshStandardMaterial({ roughness: 0.3 }), geo.stickers.length);
    this.frames = make(frameGeometry(outline, 0.034), frameMaterial(), geo.stickers.length);
    this.frames.count = 0;
    this.place();
    this.stage.root.add(this.arrow.group);
    this.setState(this.state);

    this.stage.listen({
      pick: (e) => this.pick(e),
      tap: (i) => this.clickCb?.(i),
      hover: (i) => {
        this.hovered = i;
        this.refreshColors();
      },
      canTap: () => !!this.clickCb,
      canHover: () => this.interactive,
    });
  }

  /** coloca as peças no lugar; `turn` gira as que estão na camada */
  private place(turn?: { rot: THREE.Matrix4; bodies: Set<number>; stickers: Set<number> }) {
    const m = new THREE.Matrix4();
    const at = (home: THREE.Matrix4, moving?: boolean) => (turn && moving ? m.multiplyMatrices(turn.rot, home) : home);
    this.bodyHome.forEach((h, i) => this.bodies.setMatrixAt(i, at(h, turn?.bodies.has(i))));
    this.stickerHome.forEach((h, i) => this.stickers.setMatrixAt(i, at(h, turn?.stickers.has(i))));
    let k = 0;
    for (const i of this.highlight) this.frames.setMatrixAt(k++, at(this.stickerHome[i], turn?.stickers.has(i)));
    this.frames.count = k;
    for (const mesh of [this.bodies, this.stickers, this.frames]) mesh.instanceMatrix.needsUpdate = true;
    this.stage.invalidate();
  }

  private pick(e: PointerEvent): number {
    const h = this.stage.hit(e, [this.bodies, this.stickers]);
    return h && h.object === this.stickers ? h.instanceId! : -1; // -1: atingiu o corpo preto primeiro
  }

  private tick(now: number): boolean {
    this.arrow.tick(now);
    if (this.highlight.size) (this.frames.material as THREE.MeshBasicMaterial).opacity = framePulse(now);
    return this.highlight.size > 0 || this.arrow.active;
  }

  private refreshColors() {
    const dim = this.highlight.size > 0;
    const c = new THREE.Color();
    this.state.forEach((key, i) => this.stickers.setColorAt(i, stickerColor(c, this.palette[key], { dimmed: dim && !this.highlight.has(i), hovered: i === this.hovered })));
    this.stickers.instanceColor!.needsUpdate = true;
    this.stage.invalidate();
  }

  setState(state: PuzzleState) {
    this.state = [...state];
    this.refreshColors();
  }

  getState() {
    return [...this.state];
  }

  setHighlight(stickers: number[]) {
    this.highlight = new Set(stickers);
    this.place();
    this.refreshColors();
  }

  onStickerClick(cb: ((i: number) => void) | null) {
    this.clickCb = cb;
  }

  setInteractive(paint: boolean) {
    this.interactive = paint;
    this.stage.canvas.style.cursor = paint ? 'grab' : '';
  }

  setAutoRotate(on: boolean) {
    this.stage.controls.autoRotate = on;
  }

  /** Gira a câmera suavemente para mostrar os adesivos indicados (mantendo a frente reconhecível). */
  focusCamera(stickers: number[]) {
    this.stage.lookFrom(this.bestDiagonal(stickers));
  }

  /**
   * Escolhe uma das 8 vistas em diagonal (cada uma mostra 3 faces do cubo) — nunca
   * uma vista reta de uma face só. Vence a que mostra melhor os adesivos em foco,
   * com preferência por ver o topo e a frente e por não trocar de lado à toa.
   */
  bestDiagonal(stickers: number[]): THREE.Vector3 {
    const base = this.defaultCamPos.clone().normalize();
    if (!stickers.length) return base;
    const normals = stickers.map((i) => new THREE.Vector3(...this.geo.stickers[i].normal));
    const cur = this.stage.camera.position;
    let best = base;
    let bestScore = -Infinity;
    for (const sx of [1, -1])
      for (const sy of [1, -1])
        for (const sz of [1, -1]) {
          const d = new THREE.Vector3(base.x * sx, base.y * sy, base.z * sz);
          const seen = normals.reduce((a, n) => a + Math.max(0, n.dot(d)), 0) / normals.length;
          const score =
            seen * 3 +
            (sz > 0 ? 0.35 : 0) + // frente visível
            (sy > 0 ? 0.25 : 0) + // topo visível
            (Math.sign(cur.x) === sx && Math.sign(cur.y) === sy && Math.sign(cur.z) === sz ? 0.15 : 0); // não pular de lado
          if (score > bestScore) {
            bestScore = score;
            best = d;
          }
        }
    return best;
  }

  resetCamera() {
    this.stage.resetCamera();
  }

  showMoveHint(move: string | null) {
    this.stage.invalidate();
    if (move === this.hintMove) return;
    this.hintMove = move;
    if (!move) return this.arrow.set(null, this.stage.viewPos);
    const mv = parseMove(move);
    const axisArr = FACE_FRAME[mv.face].n;
    const angle = mv.turns === 3 ? Math.PI / 2 : (-Math.PI / 2) * mv.turns;
    const layer = this.geo.stickers
      .filter((s) => this.geo.inLayer(s, mv))
      .map((s) => ({ pos: new THREE.Vector3(...s.cubie2).multiplyScalar(0.5).add(new THREE.Vector3(...s.normal).multiplyScalar(0.5)), normal: new THREE.Vector3(...s.normal) }));
    // o lado do arco é escolhido pela posição final da câmera (ela pode estar girando)
    this.arrow.set(arrowFor(new THREE.Vector3(...axisArr), angle, layer, this.geo.n / 2), this.stage.viewPos);
  }

  animateMove(move: string, durationMs: number): Promise<void> {
    // primeiro a câmera termina de girar; só depois o movimento é animado
    this.queue = this.queue.then(() => (durationMs > 0 ? this.stage.settled() : undefined)).then(() => this.runMove(move, durationMs));
    return this.queue;
  }

  private runMove(move: string, durationMs: number): Promise<void> {
    if (this.stage.disposed) return Promise.resolve();
    this.showMoveHint(null);
    const mv = parseMove(move);
    const finish = () => {
      const map = this.geo.locationMap(move);
      this.state = this.geo.apply(this.state, move);
      this.highlight = new Set([...this.highlight].map((i) => map[i]));
      this.place();
      this.refreshColors();
    };
    if (durationMs <= 0) {
      finish();
      return Promise.resolve();
    }
    const axisArr = FACE_FRAME[mv.face].n;
    const axis = new THREE.Vector3(...axisArr);
    const inLayer = (p: readonly number[]) => layerHit(p[0] * axisArr[0] + p[1] * axisArr[1] + p[2] * axisArr[2], this.geo.n, mv);
    const bodies = new Set(this.bodyPos.flatMap((p, i) => (inLayer(p) ? [i] : [])));
    const stickers = new Set(this.geo.stickers.filter((s) => inLayer(s.cubie2)).map((s) => s.index));
    const total = mv.turns === 3 ? Math.PI / 2 : (-Math.PI / 2) * mv.turns;
    const dur = mv.turns === 2 ? durationMs * 1.5 : durationMs;
    const rot = new THREE.Matrix4();
    return new Promise((resolve) => {
      const t0 = performance.now();
      const step = () => {
        if (this.stage.disposed) return resolve();
        const t = Math.min(1, (performance.now() - t0) / dur);
        if (t < 1) {
          this.place({ rot: rot.makeRotationAxis(axis, total * easeInOut(t)), bodies, stickers });
          requestAnimationFrame(step);
          return;
        }
        finish();
        resolve();
      };
      requestAnimationFrame(step);
    });
  }

  dispose() {
    this.arrow.clear();
    this.stage.dispose();
  }
}
