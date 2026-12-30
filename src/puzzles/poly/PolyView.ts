import * as THREE from 'three';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { PuzzleState, PuzzleView } from '../../core/types';
import { roundedPolyhedron } from './rounded';
import { MoveArrow, arrowFor } from '../movearrow';
import { Stage, UNKNOWN_HEX, easeInOut, frameGeometry, frameMaterial, framePulse, outlineOf, stickerColor } from '../stage';

type V3 = [number, number, number];

export interface PolyMoveInfo {
  axis: V3;
  /** radianos; negativo = horário visto de fora */
  angle: number;
  layer: number[];
  /** o plano de corte é dot(p, axis) = cut */
  cut: number;
  /** peças sem adesivo que giram junto (o miolo preto do Kilominx), índices em `pieces` */
  pieces?: number[];
}

export interface PolyViewOptions {
  /**
   * `poly` é o adesivo plano; adesivos curvos (Mastermorphix) trazem também `facets`, os
   * pedacinhos planos que formam a superfície (desenhados com sombreado suave) e `walls`, as
   * paredes de corte da peça na mesma cor (peças de plástico colorido, sem adesivo).
   * `outline` é o contorno por onde passa a moldura do destaque (padrão: a borda do adesivo)
   */
  stickers: { index: number; poly: V3[]; normal: V3; facets?: V3[][]; walls?: V3[][]; normals?: V3[][]; outline?: V3[] }[];
  bodyFaces: V3[][];
  palette: Record<string, string>;
  solved: PuzzleState;
  apply: (state: PuzzleState, move: string) => PuzzleState;
  locationMap: (move: string) => Int32Array;
  moveInfo: (move: string) => PolyMoveInfo;
  /** direção padrão da câmera e candidatas a "vista diagonal" */
  defaultDir: V3;
  viewDirs: V3[];
  radius: number;
  /** distância da câmera (padrão: 5,4 raios); menor = puzzle maior no quadro */
  camDist?: number;
  /**
   * Peças separadas (opcional): cada uma é um sólido convexo com seus adesivos.
   * Com elas o visual ganha frestas entre as peças e o giro move as peças de verdade.
   */
  pieces?: { faces: V3[][]; stickers: number[] }[];
  /** núcleo que aparece nas frestas; precisa ficar abaixo de todos os planos de corte */
  core?: V3[][];
  /** cantos arredondados dos adesivos (fração da menor aresta) */
  stickerRound?: number;
  /** raio do arredondamento das quinas das peças (como as peças dos cubos) */
  pieceRound?: number;
  /**
   * Puzzles que mudam de forma (Mastermorphix): cada peça leva o próprio formato e as
   * próprias cores. `layout` devolve a rotação de cada peça (matriz 3x3, linha a linha) e a
   * cor de cada adesivo — ou null quando o estado está na forma de casa (cores do estado).
   * `moving` diz quais peças giram no movimento.
   */
  morph?: {
    layout(state: PuzzleState): { rots: number[][]; colors: string[] } | null;
    moving(state: PuzzleState, move: string): number[];
  };
}

const v3 = (p: V3) => new THREE.Vector3(...p);

/** triangulação em leque de um polígono convexo */
function polyGeometry(points: THREE.Vector3[]): THREE.BufferGeometry {
  const pos: number[] = [];
  for (let i = 1; i < points.length - 1; i++) pos.push(...points[0].toArray(), ...points[i].toArray(), ...points[i + 1].toArray());
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

/** superfície curva feita de polígonos planos: vértices iguais unidos para o sombreado ficar suave */
function curvedGeometry(facets: V3[][], lift: number, walls: V3[][] = []): THREE.BufferGeometry {
  const pos: number[] = [];
  for (const f of facets) for (let i = 1; i < f.length - 1; i++) pos.push(...f[0], ...f[i], ...f[i + 1]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  const merged = mergeVertices(g, 1e-5);
  merged.computeVertexNormals();
  // um tiquinho para fora, para não brigar com o corpo da peça
  const p = merged.getAttribute('position'), n = merged.getAttribute('normal');
  for (let i = 0; i < p.count; i++) p.setXYZ(i, p.getX(i) + n.getX(i) * lift, p.getY(i) + n.getY(i) * lift, p.getZ(i) + n.getZ(i) * lift);
  if (!walls.length) return merged;
  // paredes planas (sombra reta, sem misturar com a curva): cada triângulo com a sua normal
  const smooth = merged.toNonIndexed();
  const sp = Array.from(smooth.getAttribute('position').array as Float32Array);
  const sn = Array.from(smooth.getAttribute('normal').array as Float32Array);
  for (const f of walls) {
    const a = new THREE.Vector3(...f[0]), b = new THREE.Vector3(...f[1]), c = new THREE.Vector3(...f[2]);
    const nn = new THREE.Vector3().crossVectors(b.clone().sub(a), c.clone().sub(a)).normalize();
    for (let i = 1; i < f.length - 1; i++)
      for (const q of [f[0], f[i], f[i + 1]]) {
        sp.push(q[0] + nn.x * lift, q[1] + nn.y * lift, q[2] + nn.z * lift);
        sn.push(nn.x, nn.y, nn.z);
      }
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(sp, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(sn, 3));
  return out;
}

/** superfície com as normais já calculadas (peças arredondadas): cada vértice com a sua */
function shadedGeometry(facets: V3[][], normals: V3[][], lift: number): THREE.BufferGeometry {
  const pos: number[] = [], nrm: number[] = [];
  facets.forEach((f, k) => {
    const ns = normals[k];
    for (let i = 1; i < f.length - 1; i++)
      for (const j of [0, i, i + 1]) {
        const p = f[j], n = ns[j];
        pos.push(p[0] + n[0] * lift, p[1] + n[1] * lift, p[2] + n[2] * lift);
        nrm.push(n[0], n[1], n[2]);
      }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  return g;
}

/** adesivo com cantos arredondados, desenhado no plano da face (frame u, w, n) */
function roundedSticker(points: THREE.Vector3[], normal: THREE.Vector3, scale: number, roundFrac: number) {
  const c = points.reduce((a, p) => a.add(p), new THREE.Vector3()).multiplyScalar(1 / points.length);
  const u = points[0].clone().sub(c).normalize();
  const w = new THREE.Vector3().crossVectors(normal, u).normalize();
  let pts = points.map((p) => {
    const d = p.clone().sub(c);
    return new THREE.Vector2(d.dot(u) * scale, d.dot(w) * scale);
  });
  // garante sentido anti-horário no plano
  let area = 0;
  for (let i = 0; i < pts.length; i++) area += pts[i].x * pts[(i + 1) % pts.length].y - pts[(i + 1) % pts.length].x * pts[i].y;
  if (area < 0) pts = pts.reverse();
  const edges = pts.map((p, i) => p.distanceTo(pts[(i + 1) % pts.length]));
  const r0 = Math.min(...edges) * roundFrac;
  const shape = new THREE.Shape();
  pts.forEach((p, i) => {
    const prev = pts[(i + pts.length - 1) % pts.length];
    const next = pts[(i + 1) % pts.length];
    const r = Math.min(r0, p.distanceTo(prev) * 0.45, p.distanceTo(next) * 0.45);
    const a = p.clone().add(prev.clone().sub(p).normalize().multiplyScalar(r));
    const b = p.clone().add(next.clone().sub(p).normalize().multiplyScalar(r));
    if (i === 0) shape.moveTo(a.x, a.y);
    else shape.lineTo(a.x, a.y);
    shape.quadraticCurveTo(p.x, p.y, b.x, b.y);
  });
  shape.closePath();
  const geo = new THREE.ShapeGeometry(shape, 5);
  const outline = shape.getPoints(5).slice(0, -1).map((p) => new THREE.Vector3(p.x, p.y, 0));
  const basis = new THREE.Matrix4().makeBasis(u, w, normal);
  return { geo, outline, center: c, quat: new THREE.Quaternion().setFromRotationMatrix(basis) };
}

/** corta um polígono convexo pelo semiespaço dot(p, n) * sign >= c * sign */
function clip(poly: THREE.Vector3[], n: THREE.Vector3, c: number, keepAbove: boolean): THREE.Vector3[] {
  const out: THREE.Vector3[] = [];
  const side = (p: THREE.Vector3) => (p.dot(n) - c) * (keepAbove ? 1 : -1);
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const sa = side(a), sb = side(b);
    if (sa >= 0) out.push(a);
    if (sa * sb < 0) out.push(a.clone().lerp(b, sa / (sa - sb)));
  }
  return out;
}

/** Visual 3D de um poliedro com adesivos (Megaminx, Pyraminx...). */
export class PolyView implements PuzzleView {
  readonly element: HTMLDivElement;
  private stage: Stage;
  private root: THREE.Group;
  private body: THREE.Mesh;
  private pieceMeshes: THREE.Mesh[] = [];
  private pieceHomes: { pos: THREE.Vector3; quat: THREE.Quaternion }[] = [];
  private pieceOfSticker = new Map<number, number>();
  private bodyMat = new THREE.MeshStandardMaterial({ color: 0x14161c, roughness: 0.55, side: THREE.DoubleSide });
  /** contorno de cada adesivo (para a moldura do destaque, montada só quando aparece) */
  private outlines: THREE.Vector3[][] = [];
  private frames = new Map<number, THREE.Mesh>();
  private frameMat = frameMaterial();
  private stickerMeshes: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>[] = [];
  private homes: { pos: THREE.Vector3; quat: THREE.Quaternion }[] = [];
  private state: PuzzleState;
  private highlight = new Set<number>();
  private clickCb: ((i: number) => void) | null = null;
  private interactive = false;
  private hovered = -1;
  private queue: Promise<void> = Promise.resolve();
  private readonly defaultCamPos: THREE.Vector3;
  private arrow = new MoveArrow();
  private hintMove: string | null = null;
  /** só nos puzzles que mudam de forma: cor de cada adesivo pelo dono e rotação de cada peça */
  private morphColors: string[] | null = null;
  private pieceQuats: THREE.Quaternion[] = [];

  constructor(container: HTMLElement, private o: PolyViewOptions) {
    this.state = [...o.solved];
    this.defaultCamPos = v3(o.defaultDir).normalize().multiplyScalar(o.camDist ?? o.radius * 5.4);
    this.stage = new Stage(container, { camPos: this.defaultCamPos, near: 0.05, tick: (now) => this.tick(now) });
    this.element = this.stage.element;
    this.root = this.stage.root;
    this.root.add(this.arrow.group);

    this.body = this.buildBody(o.bodyFaces.map((f) => f.map(v3)));
    if (o.pieces) {
      // núcleo escuro (aparece nas frestas) + uma malha por peça
      if (o.core) {
        this.body.geometry.dispose();
        this.body = this.buildBody(o.core.map((f) => f.map(v3)));
      } else this.body.scale.setScalar(0.9);
      o.pieces.forEach((pc, pi) => {
        const rounded = o.pieceRound ? roundedPolyhedron(pc.faces, o.pieceRound) : null;
        const mesh = rounded ? new THREE.Mesh(rounded, this.bodyMat) : this.buildBody(pc.faces.map((f) => f.map(v3)));
        this.root.add(mesh);
        this.pieceMeshes.push(mesh);
        this.pieceHomes.push({ pos: mesh.position.clone(), quat: mesh.quaternion.clone() });
        pc.stickers.forEach((i) => this.pieceOfSticker.set(i, pi));
      });
    }
    this.root.add(this.body);
    for (const st of o.stickers) {
      const n = v3(st.normal);
      const pts = st.poly.map(v3);
      const mat = new THREE.MeshStandardMaterial({ color: UNKNOWN_HEX, roughness: 0.3, side: THREE.DoubleSide });
      let mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
      if (st.facets && st.normals) {
        mesh = new THREE.Mesh(shadedGeometry(st.facets, st.normals, o.radius * 0.003), mat);
        this.outlines[st.index] = st.outline?.map(v3) ?? outlineOf(st.facets);
      } else if (st.facets) {
        // superfície curva: os pedacinhos juntos, com os vértices compartilhados (sombra suave)
        mesh = new THREE.Mesh(curvedGeometry(st.facets, o.radius * 0.004, st.walls), mat);
        this.outlines[st.index] = outlineOf(st.facets);
      } else if (o.stickerRound) {
        const r = roundedSticker(pts, n, 0.9, o.stickerRound);
        mesh = new THREE.Mesh(r.geo, mat);
        this.outlines[st.index] = r.outline;
        mesh.position.copy(r.center.clone().add(n.clone().multiplyScalar(o.radius * 0.004)));
        mesh.quaternion.copy(r.quat);
      } else {
        const c = pts.reduce((a, p) => a.add(p), new THREE.Vector3()).multiplyScalar(1 / pts.length);
        const local = pts.map((p) => p.clone().sub(c).multiplyScalar(0.91));
        mesh = new THREE.Mesh(polyGeometry(local), mat);
        this.outlines[st.index] = local;
        mesh.position.copy(c.clone().add(n.clone().multiplyScalar(o.radius * 0.006)));
      }
      mesh.userData.index = st.index;
      this.root.add(mesh);
      this.stickerMeshes[st.index] = mesh;
      this.homes[st.index] = { pos: mesh.position.clone(), quat: mesh.quaternion.clone() };
    }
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

  private buildBody(faces: THREE.Vector3[][]) {
    const geos = faces.map((f) => polyGeometry(f.map((p) => p.clone().multiplyScalar(0.995))));
    const merged = new THREE.BufferGeometry();
    const pos: number[] = [];
    geos.forEach((g) => pos.push(...(g.getAttribute('position').array as Float32Array)));
    merged.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    merged.computeVertexNormals();
    return new THREE.Mesh(merged, this.bodyMat);
  }

  /** corpo cortado pelo plano: parte que gira (cap) e o resto, cada um com a tampa do corte */
  private splitBody(n: THREE.Vector3, c: number) {
    const faces = this.o.bodyFaces.map((f) => f.map(v3));
    const capFaces = faces.map((f) => clip(f, n, c, true)).filter((f) => f.length >= 3);
    const restFaces = faces.map((f) => clip(f, n, c, false)).filter((f) => f.length >= 3);
    // tampa do corte: pontos sobre o plano, em ordem angular
    const onPlane = capFaces.flat().filter((p) => Math.abs(p.dot(n) - c) < 1e-6);
    const center = onPlane.reduce((a, p) => a.add(p), new THREE.Vector3()).multiplyScalar(1 / Math.max(1, onPlane.length));
    const u = new THREE.Vector3().crossVectors(n, Math.abs(n.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)).normalize();
    const w = new THREE.Vector3().crossVectors(n, u);
    const uniq: THREE.Vector3[] = [];
    for (const p of onPlane) if (!uniq.some((q) => q.distanceToSquared(p) < 1e-10)) uniq.push(p);
    uniq.sort((a, b) => Math.atan2(a.clone().sub(center).dot(w), a.clone().sub(center).dot(u)) - Math.atan2(b.clone().sub(center).dot(w), b.clone().sub(center).dot(u)));
    if (uniq.length >= 3) {
      capFaces.push(uniq);
      restFaces.push(uniq);
    }
    return { cap: this.buildBody(capFaces), rest: this.buildBody(restFaces) };
  }

  private pick(e: PointerEvent): number {
    const h = this.stage.hit(e, [this.body, ...this.pieceMeshes, ...this.stickerMeshes]);
    return h && typeof h.object.userData.index === 'number' ? h.object.userData.index : -1;
  }

  private tick(now: number): boolean {
    this.arrow.tick(now);
    if (this.highlight.size) this.frameMat.opacity = framePulse(now);
    return this.highlight.size > 0 || this.arrow.active;
  }

  /** a moldura branca dos adesivos em foco (presa ao adesivo: gira junto com ele) */
  private updateFrames() {
    for (const [i, f] of this.frames) f.visible = this.highlight.has(i);
    for (const i of this.highlight) {
      const m = this.stickerMeshes[i], line = this.outlines[i];
      if (!m || this.frames.has(i) || line.length < 3) continue;
      const f = new THREE.Mesh(frameGeometry(line, this.o.radius * 0.014), this.frameMat);
      m.add(f);
      this.frames.set(i, f);
    }
  }

  private refreshColors() {
    const dim = this.highlight.size > 0;
    const colors = this.morphColors ?? this.state;
    this.stickerMeshes.forEach((m, i) => stickerColor(m.material.color, this.o.palette[colors[i]], { dimmed: dim && !this.highlight.has(i), hovered: i === this.hovered }));
    this.updateFrames();
    this.stage.invalidate();
  }

  setState(state: PuzzleState) {
    this.state = [...state];
    this.applyMorph();
    this.refreshColors();
  }

  /** puzzles que mudam de forma: coloca cada peça (e seus adesivos) na rotação do estado */
  private applyMorph() {
    if (!this.o.morph) return;
    const L = this.o.morph.layout(this.state);
    this.morphColors = L?.colors ?? null;
    this.pieceQuats = this.pieceMeshes.map((pm, pi) => {
      const r = L?.rots[pi];
      const q = r ? new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().set(r[0], r[1], r[2], 0, r[3], r[4], r[5], 0, r[6], r[7], r[8], 0, 0, 0, 0, 1)) : new THREE.Quaternion();
      const h = this.pieceHomes[pi];
      pm.position.copy(h.pos).applyQuaternion(q);
      pm.quaternion.copy(q).multiply(h.quat);
      return q;
    });
    this.pieceOfSticker.forEach((pi, i) => {
      const m = this.stickerMeshes[i], h = this.homes[i], q = this.pieceQuats[pi];
      if (!m || !q) return;
      m.position.copy(h.pos).applyQuaternion(q);
      m.quaternion.copy(q).multiply(h.quat);
    });
  }
  getState() {
    return [...this.state];
  }
  setHighlight(stickers: number[]) {
    this.highlight = new Set(stickers);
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

  /** escolhe, entre as vistas diagonais, a que mostra melhor os adesivos em foco */
  focusCamera(stickers: number[]) {
    if (!stickers.length) return;
    const normals = stickers.map((i) => v3(this.o.stickers.find((s) => s.index === i)!.normal));
    const cur = this.stage.camera.position.clone().normalize();
    let best = this.defaultCamPos.clone().normalize(), bestScore = -Infinity;
    for (const d0 of this.o.viewDirs) {
      const d = v3(d0).normalize();
      const seen = normals.reduce((a, n) => a + Math.max(0, n.dot(d)), 0) / normals.length;
      const score = seen * 3 + (d.z > 0 ? 0.35 : 0) + (d.y > 0 ? 0.25 : 0) + (d.dot(cur) > 0.97 ? 0.15 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = d;
      }
    }
    this.stage.lookFrom(best);
  }

  resetCamera() {
    this.stage.resetCamera();
  }

  showMoveHint(move: string | null) {
    this.stage.invalidate();
    if (move === this.hintMove) return;
    this.hintMove = move;
    if (!move) return this.arrow.set(null, this.stage.viewPos);
    const info = this.o.moveInfo(move);
    let layer: { pos: THREE.Vector3; normal: THREE.Vector3 }[];
    if (this.o.morph) {
      const moving = new Set(this.o.morph.moving(this.state, move));
      layer = this.o.stickers
        .filter((s) => moving.has(this.pieceOfSticker.get(s.index)!))
        .map((s) => {
          const q = this.pieceQuats[this.pieceOfSticker.get(s.index)!] ?? new THREE.Quaternion();
          const c = s.poly.reduce((a, p) => a.add(v3(p)), new THREE.Vector3()).multiplyScalar(1 / s.poly.length);
          return { pos: c.applyQuaternion(q), normal: v3(s.normal).normalize().applyQuaternion(q) };
        });
    } else {
      const inLayer = new Set(info.layer);
      layer = this.o.stickers
        .filter((s) => inLayer.has(s.index))
        .map((s) => ({
          pos: s.poly.reduce((a, p) => a.add(v3(p)), new THREE.Vector3()).multiplyScalar(1 / s.poly.length),
          normal: v3(s.normal).normalize(),
        }));
    }
    this.arrow.set(arrowFor(v3(info.axis), info.angle, layer, this.o.radius), this.stage.viewPos);
  }

  animateMove(move: string, durationMs: number): Promise<void> {
    this.queue = this.queue.then(() => (durationMs > 0 ? this.stage.settled() : undefined)).then(() => this.runMove(move, durationMs));
    return this.queue;
  }

  private runMove(move: string, durationMs: number): Promise<void> {
    if (this.stage.disposed) return Promise.resolve();
    this.showMoveHint(null);
    const finish = () => {
      const map = this.o.locationMap(move);
      this.state = this.o.apply(this.state, move);
      this.highlight = new Set([...this.highlight].map((i) => map[i]));
      this.applyMorph();
      this.refreshColors();
    };
    if (durationMs <= 0) {
      finish();
      return Promise.resolve();
    }
    const info = this.o.moveInfo(move);
    const axis = v3(info.axis).normalize();
    const pivot = new THREE.Group();
    this.root.add(pivot);
    const usePieces = this.pieceMeshes.length > 0;
    // puzzles que mudam de forma: giram as peças que estão na camada agora (com seus adesivos)
    const morphMoving = this.o.morph ? new Set(this.o.morph.moving(this.state, move)) : null;
    const layer = morphMoving
      ? this.stickerMeshes.filter((m) => morphMoving.has(this.pieceOfSticker.get(m.userData.index as number)!))
      : info.layer.map((i) => this.stickerMeshes[i]);
    const movingPieces = morphMoving
      ? [...morphMoving].map((pi) => this.pieceMeshes[pi])
      : usePieces
        ? [...new Set([...info.layer.map((i) => this.pieceOfSticker.get(i)!), ...(info.pieces ?? [])])].map((pi) => this.pieceMeshes[pi])
        : [];
    let cap: THREE.Mesh | null = null, rest: THREE.Mesh | null = null;
    if (usePieces) for (const pm of movingPieces) pivot.attach(pm);
    else {
      ({ cap, rest } = this.splitBody(axis, info.cut));
      this.body.visible = false;
      this.root.add(rest);
      pivot.add(cap);
    }
    for (const m of layer) pivot.attach(m);
    const dur = Math.abs(info.angle) > 1.5 ? durationMs * 1.4 : durationMs;
    return new Promise((resolve) => {
      const t0 = performance.now();
      const step = () => {
        if (this.stage.disposed) return resolve();
        this.stage.invalidate();
        const t = Math.min(1, (performance.now() - t0) / dur);
        pivot.quaternion.setFromAxisAngle(axis, info.angle * easeInOut(t));
        if (t < 1) {
          requestAnimationFrame(step);
          return;
        }
        for (const m of layer) {
          this.root.add(m);
          const h = this.homes[m.userData.index as number];
          m.position.copy(h.pos);
          m.quaternion.copy(h.quat);
        }
        // peças voltam para casa: pela simetria, cada uma tem o mesmo formato da que estava lá
        for (const pm of movingPieces) {
          this.root.add(pm);
          const h = this.pieceHomes[this.pieceMeshes.indexOf(pm)];
          pm.position.copy(h.pos);
          pm.quaternion.copy(h.quat);
        }
        this.root.remove(pivot);
        if (cap && rest) {
          this.root.remove(rest);
          cap.geometry.dispose();
          rest.geometry.dispose();
        }
        this.body.visible = true;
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
