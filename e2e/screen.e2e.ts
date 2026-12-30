/**
 * A primeira tela e o 3D: o que a pessoa precisa aparece sem rolar, os botões têm tamanho de
 * dedo, as cores do 3D são as da paleta e o puzzle não some. Roda também no motor do iPhone.
 */
import { expect, test, type Page } from '@playwright/test';

const isPhone = (project: string) => project !== 'computador';

async function openTutorial(page: Page, path = '/3x3') {
  await page.goto(path);
  await page.click('[data-act="random"]');
  await page.click('[data-act="solve"]');
  await expect(page.locator('.step-panel .chip').first()).toBeVisible({ timeout: 60_000 });
}

/** cores (r,g,b) mais comuns na área do 3D, da maior para a menor */
async function canvasColors(page: Page) {
  const png = (await page.locator('.view-host').screenshot()).toString('base64');
  return page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const g = c.getContext('2d')!;
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    const sum = new Map<number, number[]>();
    for (let i = 0; i < d.length; i += 4) {
      const k = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
      const s = sum.get(k) ?? [0, 0, 0, 0];
      s[0]++;
      s[1] += d[i];
      s[2] += d[i + 1];
      s[3] += d[i + 2];
      sum.set(k, s);
    }
    const total = c.width * c.height;
    return [...sum.values()].sort((a, b) => b[0] - a[0]).map((s) => ({ part: s[0] / total, rgb: s.slice(1).map((v) => Math.round(v / s[0])) }));
  }, png);
}
const saturated = (rgb: number[]) => Math.max(...rgb) - Math.min(...rgb) > 90;

test('tutorial: os controles aparecem inteiros sem rolar, e o 3D também está na tela', async ({ page }, info) => {
  const sizes = isPhone(info.project.name) ? [[320, 568], [360, 640], [390, 664], [734, 343]] : [[1366, 768], [1024, 716]];
  await openTutorial(page);
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(page.locator('.ctl.main')).toBeInViewport({ ratio: 1 });
    await expect(page.locator('.view-host'), `${width}x${height}`).toBeInViewport({ ratio: 0.55 });
  }
});

test('página inicial: o botão "Resolver meu" aparece sem rolar', async ({ page }, info) => {
  const sizes = isPhone(info.project.name) ? [[320, 568], [375, 667], [734, 343]] : [[1366, 768], [1024, 716]];
  await page.goto('/');
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await expect(page.locator('#hero-go'), `${width}x${height}`).toBeInViewport({ ratio: 1 });
  }
});

test('celular: botões com pelo menos 44 px e campos sem zoom no iPhone', async ({ page }, info) => {
  test.skip(!isPhone(info.project.name), 'só com o dedo');
  for (const path of ['/', '/3x3', '/cronometro', '/algoritmos', '/padroes', '/notacao']) {
    await page.goto(path);
    await expect(page.locator('main h1').first()).toBeAttached();
    await page.waitForTimeout(400);
    const bad = await page.evaluate(() => {
      const out: string[] = [];
      for (const e of document.querySelectorAll<HTMLElement>('main a, main button, main select, main summary, .footer a, .topbar a, .topbar button')) {
        const r = e.getBoundingClientRect();
        // links no meio do texto e os adesivos da planificação ficam de fora (o 3D é o jeito de pintar com o dedo)
        if (!r.width || getComputedStyle(e).display === 'inline' || e.matches('.st')) continue;
        if (Math.min(r.width, r.height) < 43.5) out.push(`${e.tagName}.${e.className} ${Math.round(r.width)}x${Math.round(r.height)}`);
        if (e.tagName === 'SELECT' && parseFloat(getComputedStyle(e).fontSize) < 16) out.push(`${e.className} letra pequena`);
      }
      return out;
    });
    expect(bad, path).toEqual([]);
  }
});

test('cores do 3D: cubo resolvido mostra verde, laranja e amarelo da paleta', async ({ page }) => {
  await page.goto('/3x3');
  await page.click('[data-act="solved"]');
  await page.waitForTimeout(600);
  const found = (await canvasColors(page)).filter((c) => c.part > 0.01 && saturated(c.rgb)).map((c) => c.rgb);
  for (const want of [[0, 166, 81], [255, 106, 19], [255, 213, 0]]) {
    const err = Math.min(...found.map((f) => Math.hypot(...f.map((v, i) => v - want[i]))));
    expect(err, `${want} em ${JSON.stringify(found)}`).toBeLessThan(65);
  }
});

test('o puzzle volta sozinho quando o aparelho tira e devolve a placa de vídeo', async ({ page }) => {
  for (const path of ['/3x3', '/megaminx']) {
    await page.goto(path);
    await page.click('[data-act="solved"]');
    await page.waitForTimeout(500);
    const colored = async () => (await canvasColors(page)).filter((c) => saturated(c.rgb)).reduce((a, c) => a + c.part, 0);
    const before = await colored();
    expect(before, path).toBeGreaterThan(0.08);
    await page.evaluate(async () => {
      const c = document.querySelector<HTMLCanvasElement>('.view-host canvas')!;
      const ext = (c.getContext('webgl2') ?? c.getContext('webgl'))!.getExtension('WEBGL_lose_context')!;
      ext.loseContext();
      await new Promise((r) => setTimeout(r, 300));
      ext.restoreContext();
      await new Promise((r) => setTimeout(r, 500));
    });
    // sem arrastar nem tocar em nada, o desenho volta (a folga é o adesivo clareado sob o mouse)
    await expect.poll(colored, { message: path }).toBeGreaterThan(before * 0.85);
  }
});

test('cronômetro: a área do tempo não pula quando o embaralho chega', async ({ page }, info) => {
  test.skip(info.project.name === 'iphone', 'o Safari não mede os pulos');
  await page.addInitScript(() => {
    const w = window as unknown as { cls: number };
    w.cls = 0;
    new PerformanceObserver((l) => {
      for (const e of l.getEntries() as unknown as { value: number; hadRecentInput: boolean }[]) if (!e.hadRecentInput) w.cls += e.value;
    }).observe({ type: 'layout-shift', buffered: true });
  });
  await page.goto('/cronometro');
  await expect(page.locator('.tm-preview svg')).toBeVisible();
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as unknown as { cls: number }).cls)).toBeLessThan(0.05);
});

test('arquivo de uma versão antiga responde 404 (e não a página inicial), sem cache longo', async ({ request }) => {
  const res = await request.get('/assets/index-NAOEXISTE.js');
  expect(res.status()).toBe(404);
  expect(res.headers()['cache-control'] ?? '').not.toContain('immutable');
  // as páginas continuam abrindo direto pelo endereço
  expect((await request.get('/3x3')).status()).toBe(200);
  expect((await request.get('/en/timer')).status()).toBe(200);
});

test('avançar e voltar um passo depressa deixa a câmera onde estava', async ({ page }, info) => {
  test.skip(info.project.name !== 'computador', 'um basta');
  await openTutorial(page);
  await page.waitForTimeout(1000);
  for (let step = 0; step < 8; step++) {
    const before = await canvasColors(page);
    // a câmera começa a girar para o passo seguinte e, no mesmo instante, a pessoa volta
    await page.evaluate(() => {
      for (const act of ['nextStep', 'prevStep']) document.querySelector<HTMLButtonElement>(`[data-act="${act}"]`)!.click();
    });
    await page.waitForTimeout(1000);
    const after = await canvasColors(page);
    const share = (rgb: number[]) => after.filter((c) => Math.hypot(...c.rgb.map((v, k) => v - rgb[k])) < 24).reduce((a, c) => a + c.part, 0);
    const lost = before.filter((c) => c.part > 0.015 && saturated(c.rgb) && share(c.rgb) < c.part * 0.7);
    expect(lost, `passo ${step + 1}`).toEqual([]);
    await page.click('[data-act="nextStep"]');
    await page.waitForTimeout(1000);
  }
});
