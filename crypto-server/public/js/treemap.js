// ── КАРТА РЫНКА: раскладка плиток, общая для игры и админки ──────────────────
// Классический алгоритм Bruls/Huizing/Wijk — на каждом шаге собираем "ряд"
// плиток, минимизирующий худшее соотношение сторон, и режем им прямоугольник
// поперёк более длинной стороны, чтобы плитки не превращались в тонкие полоски.
function worstAspectRatio(rowAreas, shortSide) {
  const sum = rowAreas.reduce((a, b) => a + b, 0);
  if (sum <= 0) return Infinity;
  const rMax = Math.max(...rowAreas);
  const rMin = Math.min(...rowAreas);
  const s2 = shortSide * shortSide;
  return Math.max((s2 * rMax) / (sum * sum), (sum * sum) / (s2 * rMin));
}

function squarify(items, x, y, w, h) {
  const out = [];
  let remaining = items.slice();
  let rx = x, ry = y, rw = w, rh = h;
  while (remaining.length) {
    const shortSide = Math.min(rw, rh);
    let row = [remaining[0]];
    for (let i = 1; i < remaining.length; i++) {
      const candidate = row.concat(remaining[i]);
      if (worstAspectRatio(candidate.map(d => d.area), shortSide) <= worstAspectRatio(row.map(d => d.area), shortSide)) {
        row = candidate;
      } else break;
    }
    const rowSum = row.reduce((s, d) => s + d.area, 0);
    if (rw >= rh) {
      const rowWidth = rh > 0 ? rowSum / rh : 0;
      let cy = ry;
      row.forEach(item => {
        const itemH = rowWidth > 0 ? item.area / rowWidth : 0;
        out.push({ ...item, x: rx, y: cy, w: rowWidth, h: itemH });
        cy += itemH;
      });
      rx += rowWidth; rw -= rowWidth;
    } else {
      const rowHeight = rw > 0 ? rowSum / rw : 0;
      let cx = rx;
      row.forEach(item => {
        const itemW = rowHeight > 0 ? item.area / rowHeight : 0;
        out.push({ ...item, x: cx, y: ry, w: itemW, h: rowHeight });
        cx += itemW;
      });
      ry += rowHeight; rh -= rowHeight;
    }
    remaining = remaining.slice(row.length);
  }
  return out;
}

// На каком изменении (в %) цвет самый яркий: за час край шкалы ближе, чем за сутки
const MAP_LIMIT = { change1h: 3, change24h: 10 };
function treemapColor(change, limit) {
  if (change == null || !isFinite(change)) return 'hsl(220 10% 30%)';
  const t = Math.min(1, Math.abs(change) / limit);
  return `hsl(${change >= 0 ? 145 : 355} ${50 + t * 30}% ${26 + t * 16}%)`;
}

// tickers — что показать, stats — marketStats. attrs(тикер) — атрибуты ссылки,
// money(сумма) и price(тикер) — как писать деньги. Пустая строка — показывать нечего.
function treemapHtml(box, tickers, stats, period, { attrs, money, price }) {
  const w = box.clientWidth, h = box.clientHeight;
  const items = tickers
    .map(ticker => ({ ticker, value: stats[ticker]?.marketCap || 0, change: stats[ticker]?.[period] }))
    .filter(i => i.value > 0)
    .sort((a, b) => b.value - a.value);
  // Корень, а не сама капитализация: иначе рядом с BTC мелкие активы не видны
  items.forEach(i => { i.area = Math.sqrt(i.value); });
  const scale = (w * h) / items.reduce((sum, i) => sum + i.area, 0);
  return squarify(items.map(i => ({ ...i, area: i.area * scale })), 0, 0, w, h).map(t => {
    const pct  = t.change == null ? '' : `${t.change > 0 ? '+' : ''}${fmt(t.change, 2)}%`;
    const size = Math.max(11, Math.min(34, Math.sqrt(t.w * t.h) / 7));
    const line = t.h > size * 2.4 && t.w > size * 2.6;
    return `<a class="treemap-tile" ${attrs(t.ticker)} style="left:${t.x.toFixed(1)}px;top:${t.y.toFixed(1)}px;width:${t.w.toFixed(1)}px;height:${t.h.toFixed(1)}px;font-size:${size.toFixed(0)}px;background:${treemapColor(t.change, MAP_LIMIT[period])}" title="${t.ticker}: ${money(t.value)}${pct && `, ${pct}`}">${
      t.w > size * 2.2 && t.h > size * 1.2 ? `<span class="tt-ticker">${t.ticker}</span>` : ''}${
      line ? `<span class="tt-change">${pct}</span>` : ''}${
      line && t.h > size * 5 && t.w > size * 5 ? `<span class="tt-change">${price(t.ticker)}</span>` : ''}</a>`;
  }).join('');
}
