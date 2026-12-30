/**
 * A faixa do lance fica em cima do 3D (sem cobrir o puzzle). Quando uma descrição mais longa
 * ocupa mais uma linha, a faixa cresce — e não encolhe de volta, para o puzzle não ficar
 * mudando de tamanho a cada movimento.
 */
export function holdBadgeHeight(badge: HTMLElement) {
  let max = 0;
  const ro = new ResizeObserver(() => {
    if (!badge.isConnected) return ro.disconnect();
    const h = badge.offsetHeight;
    if (h <= max + 0.5) return;
    max = h;
    // no quadro seguinte: mudar o tamanho aqui dentro faz o Safari acusar um laço do observador
    requestAnimationFrame(() => (badge.style.minHeight = `${max}px`));
  });
  ro.observe(badge);
}
