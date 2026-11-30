// @ts-check
// Gráficos de líneas en SVG, sin dependencias, para el informe HTML.
//
// Criterios de diseño (los mismos en todos los gráficos):
//   · un solo eje Y por gráfico; medidas de escala distinta van en gráficos
//     separados que comparten el eje de tiempo
//   · el color identifica a la estrategia, siempre igual: HPA azul, KEDA
//     naranja; las referencias (demanda, réplicas ideales) van en gris
//   · líneas de 2 px, rejilla y ejes en gris discreto, sin líneas punteadas
//   · leyenda siempre visible y etiqueta directa al final de cada línea
//   · los colores salen de variables CSS para que el modo oscuro funcione

/**
 * @typedef {{ t: number, v: number }} Point
 * @typedef {object} ChartSeries
 * @property {string} name
 * @property {string} colorVar   variable CSS, p. ej. --series-1
 * @property {Point[]} points
 * @property {boolean} [step]    serie escalonada (réplicas)
 * @property {boolean} [reference] línea de referencia (más fina, gris)
 * @typedef {object} ChartSpec
 * @property {string} id
 * @property {string} title
 * @property {string} subtitle
 * @property {string} unit
 * @property {ChartSeries[]} series
 * @property {{ name: string, label: string, start: number, end: number }[]} phases
 * @property {number} xMax       segundos
 * @property {number} [yMax]     fuerza el máximo del eje (p. ej. 100 para %)
 * @property {number} [decimals]
 * @property {boolean} [integer] el eje solo admite marcas enteras (réplicas)
 */

const WIDTH = 920;
const HEIGHT = 250;
const MARGIN = { left: 58, right: 112, top: 30, bottom: 34 };

/** @param {string} text */
export function escapeXml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Máximo "redondo" para el eje y sus marcas.
 * @param {number} max
 * @param {boolean} [integer] solo marcas enteras
 */
export function niceScale(max, integer = false) {
  if (!(max > 0)) return { max: 1, ticks: [0, 1] };
  const rough = max / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const multiples = integer ? [1, 2, 5, 10] : [1, 2, 2.5, 5, 10];
  let unit = multiples.map((m) => m * power).find((candidate) => candidate >= rough) ?? 10 * power;
  if (integer) unit = Math.max(1, Math.round(unit));
  const top = Math.ceil(max / unit - 1e-9) * unit;
  const ticks = [];
  for (let value = 0; value <= top + unit * 1e-6; value += unit) ticks.push(Number(value.toPrecision(12)));
  return { max: top, ticks };
}

/** @param {number} value @param {number} [decimals] */
export function formatNumber(value, decimals = 0) {
  if (!Number.isFinite(value)) return '–';
  if (Math.abs(value) >= 10_000) return `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  return value.toLocaleString('es', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/**
 * Entero completo con punto como separador de miles (14.915). Para tablas y
 * consola; no depende de la versión de ICU que traiga Node.
 * @param {number} value
 */
export function formatInteger(value) {
  if (!Number.isFinite(value)) return '–';
  const digits = String(Math.round(Math.abs(value))).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${Math.round(value) < 0 ? '−' : ''}${digits}`;
}

/** @param {number} seconds */
export function formatClock(seconds) {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * @param {ChartSpec} spec
 * @returns {string} bloque HTML (figura con SVG, leyenda y tabla de datos)
 */
export function lineChart(spec) {
  const plot = { x0: MARGIN.left, x1: WIDTH - MARGIN.right, y0: MARGIN.top, y1: HEIGHT - MARGIN.bottom };
  const drawn = spec.series.filter((series) => series.points.length > 0);
  const dataMax = drawn.reduce((max, series) => series.points.reduce((m, point) => Math.max(m, point.v), max), 0);
  const scale = niceScale(spec.yMax ?? dataMax, spec.integer);
  const xMax = Math.max(1, spec.xMax);
  /** @param {number} t */
  const x = (t) => plot.x0 + (Math.min(Math.max(t, 0), xMax) / xMax) * (plot.x1 - plot.x0);
  /** @param {number} v */
  const y = (v) => plot.y1 - (Math.min(Math.max(v, 0), scale.max) / scale.max) * (plot.y1 - plot.y0);

  /** @type {string[]} */
  const parts = [];
  parts.push(`<svg viewBox="0 0 ${WIDTH} ${HEIGHT}" role="img" aria-labelledby="${spec.id}-t ${spec.id}-d" tabindex="0" focusable="true">`);
  parts.push(`<title id="${spec.id}-t">${escapeXml(spec.title)}</title><desc id="${spec.id}-d">${escapeXml(spec.subtitle)}</desc>`);

  // Rejilla horizontal y marcas del eje Y
  for (const tick of scale.ticks) {
    const yy = y(tick).toFixed(1);
    parts.push(`<line x1="${plot.x0}" x2="${plot.x1}" y1="${yy}" y2="${yy}" class="${tick === 0 ? 'axis' : 'grid'}"/>`);
    parts.push(`<text x="${plot.x0 - 8}" y="${yy}" class="tick" text-anchor="end" dominant-baseline="middle">${escapeXml(formatNumber(tick, tick % 1 === 0 ? 0 : 1))}</text>`);
  }

  // Fases: separador vertical fino y nombre arriba
  for (const phase of spec.phases) {
    const xs = x(phase.start);
    if (phase.start > 0) parts.push(`<line x1="${xs.toFixed(1)}" x2="${xs.toFixed(1)}" y1="${plot.y0}" y2="${plot.y1}" class="grid"/>`);
    const mid = (x(phase.start) + x(Math.min(phase.end, xMax))) / 2;
    parts.push(`<text x="${mid.toFixed(1)}" y="${plot.y0 - 10}" class="phase" text-anchor="middle">${escapeXml(phase.label)}</text>`);
  }

  // Marcas del eje X cada 2 minutos (o cada minuto en pruebas cortas)
  const every = xMax > 600 ? 120 : 60;
  for (let t = 0; t <= xMax; t += every) {
    parts.push(`<text x="${x(t).toFixed(1)}" y="${plot.y1 + 18}" class="tick" text-anchor="middle">${formatClock(t)}</text>`);
  }
  parts.push(`<text x="${plot.x1}" y="${HEIGHT - 2}" class="tick" text-anchor="end">min:s desde el inicio</text>`);

  // Líneas
  /** @type {{ name: string, yEnd: number, colorVar: string }[]} */
  const endLabels = [];
  for (const series of drawn) {
    const d = pathFor(series, x, y);
    const cls = series.reference ? 'line reference' : 'line';
    parts.push(`<path d="${d}" class="${cls}" style="stroke: var(${series.colorVar})"/>`);
    const last = series.points[series.points.length - 1];
    endLabels.push({ name: series.name, yEnd: y(last.v), colorVar: series.colorVar });
    if (!series.reference) {
      parts.push(`<circle cx="${x(last.t).toFixed(1)}" cy="${y(last.v).toFixed(1)}" r="4" class="dot" style="fill: var(${series.colorVar})"/>`);
    }
  }

  // Etiquetas directas al final de cada línea
  for (const label of placeLabels(endLabels, plot.y0 + 6, plot.y1)) {
    parts.push(`<text x="${plot.x1 + 10}" y="${label.y.toFixed(1)}" class="endlabel" dominant-baseline="middle">${escapeXml(label.name)}</text>`);
  }

  // Capa de interacción (la rellena el script del informe)
  parts.push(`<line class="crosshair" x1="0" x2="0" y1="${plot.y0}" y2="${plot.y1}" visibility="hidden"/>`);
  parts.push('</svg>');

  const legend = drawn
    .map((series) => `<span class="key"><svg width="18" height="8" aria-hidden="true"><line x1="1" x2="17" y1="4" y2="4" class="${series.reference ? 'line reference' : 'line'}" style="stroke: var(${series.colorVar})"/></svg>${escapeXml(series.name)}</span>`)
    .join('');

  const payload = {
    unit: spec.unit,
    decimals: spec.decimals ?? 0,
    xMax,
    plot,
    width: WIDTH,
    series: drawn.map((series) => ({ name: series.name, colorVar: series.colorVar, step: Boolean(series.step), points: series.points.map((point) => [round(point.t, 1), round(point.v, 3)]) })),
  };

  return [
    `<figure class="chart" id="${spec.id}">`,
    `<figcaption><strong>${escapeXml(spec.title)}</strong><span>${escapeXml(spec.subtitle)}</span></figcaption>`,
    drawn.length > 1 ? `<div class="legend">${legend}</div>` : '',
    drawn.length === 0 ? '<p class="empty">Sin datos para este gráfico (revisa «Calidad de los datos»).</p>' : parts.join(''),
    '<div class="tooltip" hidden></div>',
    `<script type="application/json" class="chart-data">${JSON.stringify(payload).replace(/</g, '\\u003c')}</script>`,
    dataTable(spec, drawn),
    '</figure>',
  ].join('\n');
}

/**
 * Reparte las etiquetas de fin de línea para que no se pisen ni se salgan del
 * gráfico: cada una lo más cerca posible de su línea, con 14 px de separación.
 * @param {{ name: string, yEnd: number }[]} labels
 * @param {number} top
 * @param {number} bottom
 * @returns {{ name: string, y: number }[]}
 */
export function placeLabels(labels, top, bottom) {
  const GAP = 14;
  const placed = [...labels].sort((a, b) => a.yEnd - b.yEnd).map((label) => ({ name: label.name, y: Math.min(Math.max(label.yEnd, top), bottom) }));
  for (let i = 1; i < placed.length; i += 1) {
    if (placed[i].y - placed[i - 1].y < GAP) placed[i].y = placed[i - 1].y + GAP;
  }
  // Si el empuje hacia abajo se salió, se sube el bloque desde el final.
  const overflow = placed.length > 0 ? placed[placed.length - 1].y - bottom : 0;
  if (overflow > 0) {
    placed[placed.length - 1].y = bottom;
    for (let i = placed.length - 2; i >= 0; i -= 1) {
      if (placed[i + 1].y - placed[i].y < GAP) placed[i].y = placed[i + 1].y - GAP;
    }
  }
  return placed;
}

/**
 * @param {ChartSeries} series
 * @param {(t: number) => number} x
 * @param {(v: number) => number} y
 */
function pathFor(series, x, y) {
  /** @type {string[]} */
  const cmds = [];
  series.points.forEach((point, index) => {
    const px = x(point.t).toFixed(1);
    const py = y(point.v).toFixed(1);
    if (index === 0) cmds.push(`M${px} ${py}`);
    else if (series.step) cmds.push(`H${px}`, `V${py}`);
    else cmds.push(`L${px} ${py}`);
  });
  return cmds.join(' ');
}

/**
 * Vista de tabla: los mismos datos del gráfico, muestreados cada 30 s.
 * @param {ChartSpec} spec
 * @param {ChartSeries[]} drawn
 */
function dataTable(spec, drawn) {
  if (drawn.length === 0) return '';
  const rows = [];
  for (let t = 0; t <= spec.xMax; t += 30) {
    const cells = drawn.map((series) => {
      const value = valueAtRel(series.points, t);
      return `<td>${value === null ? '–' : escapeXml(formatNumber(value, spec.decimals ?? 0))}</td>`;
    });
    rows.push(`<tr><th scope="row">${formatClock(t)}</th>${cells.join('')}</tr>`);
  }
  const head = drawn.map((series) => `<th scope="col">${escapeXml(series.name)}</th>`).join('');
  return `<details><summary>Ver datos (${escapeXml(spec.unit)})</summary><table class="data"><thead><tr><th scope="col">Tiempo</th>${head}</tr></thead><tbody>${rows.join('')}</tbody></table></details>`;
}

/** @param {Point[]} points @param {number} t */
function valueAtRel(points, t) {
  let result = null;
  for (const point of points) {
    if (point.t > t) break;
    result = point.v;
  }
  return result;
}

/** @param {number} value @param {number} digits */
function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
