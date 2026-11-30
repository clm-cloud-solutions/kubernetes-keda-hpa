// @ts-check
// Informe de una serie de corridas: ¿la conclusión se sostiene entre pares?
//
// Un par es una corrida de cada estrategia, una detrás de la otra, con la misma
// configuración. Con el orden alternado (HPA, KEDA, KEDA, HPA…) los pares son
// corridas consecutivas. Una diferencia cuenta solo si va en la misma dirección
// en todos los pares válidos; si no, el resultado es "no concluyente", por
// grande que sea la diferencia en un par.
import { CSS, HOVER_SCRIPT, comparisonRows, verdict, warningItems } from './render.mjs';
import { escapeXml, lineChart } from './svg.mjs';

/**
 * @typedef {import('./render.mjs').Kpis} Kpis
 * @typedef {import('./render.mjs').Row} Row
 * @typedef {{ id: string, strategy: string }} RunRef
 * @typedef {{ index: number, hpa: Kpis, keda: Kpis, order: string, rows: Row[], warnings: { text: string, blocking: boolean }[], valid: boolean }} Pair
 */

/** Pares válidos que hacen falta para afirmar algo. */
export const MIN_PAIRS = 3;

/** Filas que se dibujan par a par (en este orden). */
export const HEADLINE_KEYS = ['good', 'degraded', 'slow-rafaga', 'failed-rafaga', 'capacity-rafaga', 'p95-rafaga', 'replica-min', 'queue-max'];

/**
 * Agrupa corridas consecutivas de dos en dos. Cada par debe tener una de cada
 * estrategia; si no, el orden de la serie está roto y no se adivina.
 * @param {RunRef[]} runs en orden cronológico
 * @returns {{ pairs: { hpa: string, keda: string, order: string }[], leftover: string | null }}
 */
export function pairRuns(runs) {
  /** @type {{ hpa: string, keda: string, order: string }[]} */
  const pairs = [];
  for (let i = 0; i + 1 < runs.length; i += 2) {
    const [a, b] = [runs[i], runs[i + 1]];
    if (a.strategy === b.strategy) {
      throw new Error(`Las corridas ${a.id} y ${b.id} forman un par pero son las dos ${a.strategy.toUpperCase()}. Indica los ids en orden (un HPA y un KEDA por par) o marca como excluida la que sobra.`);
    }
    const hpa = a.strategy === 'hpa' ? a : b;
    const keda = a.strategy === 'keda' ? a : b;
    pairs.push({ hpa: hpa.id, keda: keda.id, order: `${a.strategy.toUpperCase()} → ${b.strategy.toUpperCase()}` });
  }
  return { pairs, leftover: runs.length % 2 === 1 ? runs[runs.length - 1].id : null };
}

/**
 * Ordena ids de corrida (hpa-20261130-143451) por su marca de tiempo, no
 * por nombre: alfabéticamente todas las HPA quedarían antes que las KEDA.
 * @param {string[]} ids
 */
export function chronological(ids) {
  const stampOf = (/** @type {string} */ id) => id.slice(id.indexOf('-') + 1);
  return [...ids].sort((a, b) => (stampOf(a) < stampOf(b) ? -1 : stampOf(a) > stampOf(b) ? 1 : 0));
}

/**
 * Claves de configuración que no coinciden entre todas las corridas.
 * @param {Record<string, string>[]} configs
 */
export function configDifferences(configs) {
  const keys = new Set(configs.flatMap((config) => Object.keys(config)));
  return [...keys].filter((key) => new Set(configs.map((config) => config[key])).size > 1).sort();
}

/**
 * Lectura de una fila a lo largo de los pares válidos.
 * @param {Row['better']} better
 * @param {('HPA' | 'KEDA' | '≈' | '')[]} verdicts uno por par válido
 * @returns {{ kind: 'info' | 'missing' | 'few' | 'holds' | 'tie' | 'mixed', winner: 'HPA' | 'KEDA' | null, text: string }}
 */
export function consistency(better, verdicts) {
  if (better === 'info') return { kind: 'info', winner: null, text: '' };
  if (verdicts.length === 0 || verdicts.some((v) => v === '')) return { kind: 'missing', winner: null, text: 'Sin datos en algún par' };
  const count = (/** @type {string} */ who) => verdicts.filter((v) => v === who).length;
  const tally = `HPA ${count('HPA')} · KEDA ${count('KEDA')} · ≈ ${count('≈')}`;
  if (verdicts.length < MIN_PAIRS) return { kind: 'few', winner: null, text: `Faltan pares (${verdicts.length} de ${MIN_PAIRS}): ${tally}` };
  for (const who of /** @type {const} */ (['HPA', 'KEDA'])) {
    if (count(who) === verdicts.length) return { kind: 'holds', winner: who, text: `${who} en ${verdicts.length} de ${verdicts.length} pares` };
  }
  if (count('≈') === verdicts.length) return { kind: 'tie', winner: null, text: `Empate en los ${verdicts.length} pares` };
  return { kind: 'mixed', winner: null, text: `No concluyente: ${tally}` };
}

/** @param {number[]} values */
export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * @param {{ hpa: Kpis, keda: Kpis, order: string }[]} input
 * @returns {Pair[]}
 */
export function buildPairs(input) {
  return input.map((pair, index) => {
    const items = warningItems(pair.hpa, pair.keda);
    return { index: index + 1, hpa: pair.hpa, keda: pair.keda, order: pair.order, rows: comparisonRows(pair.hpa, pair.keda), warnings: items, valid: !items.some((item) => item.blocking) };
  });
}

/**
 * Resumen por indicador: medianas, rango y si la diferencia se sostiene.
 * Solo cuentan los pares válidos.
 * @param {Pair[]} pairs
 */
export function summarize(pairs) {
  const valid = pairs.filter((pair) => pair.valid);
  const template = pairs[0]?.rows ?? [];
  return template.map((row, index) => {
    /** @param {'hpa' | 'keda'} side */
    const values = (side) => valid.map((pair) => pair.rows[index][side]).filter((v) => v !== null && Number.isFinite(v));
    const hpa = /** @type {number[]} */ (values('hpa'));
    const keda = /** @type {number[]} */ (values('keda'));
    const verdicts = valid.map((pair) => verdict(pair.rows[index]));
    return {
      row,
      hpa: { median: median(hpa), min: hpa.length ? Math.min(...hpa) : null, max: hpa.length ? Math.max(...hpa) : null },
      keda: { median: median(keda), min: keda.length ? Math.min(...keda) : null, max: keda.length ? Math.max(...keda) : null },
      verdicts,
      consistency: consistency(row.better, verdicts),
    };
  });
}

// ── Gráfico par a par ──────────────────────────────────────────────────────

const PW = 920;
const ROW_H = 40;
const PM = { left: 150, right: 40, top: 34, bottom: 34 };

/**
 * Escala con marcas "redondas" para un rango que no tiene por qué empezar en
 * cero: en un gráfico de puntos la posición es la que codifica el valor.
 * @param {number} lo
 * @param {number} hi
 */
export function niceRange(lo, hi) {
  // Todo en cero (p. ej. la cola nunca creció): un eje de 0 a 1 basta.
  if (lo === 0 && hi === 0) return { from: 0, to: 1, ticks: [0, 1] };
  let span = hi - lo;
  if (!(span > 0)) span = Math.abs(hi) * 0.2 || 1;
  const rough = span / 4;
  const power = 10 ** Math.floor(Math.log10(rough));
  const unit = [1, 2, 2.5, 5, 10].map((m) => m * power).find((candidate) => candidate >= rough) ?? 10 * power;
  let from = Math.floor(lo / unit - 1e-9) * unit;
  let to = Math.ceil(hi / unit + 1e-9) * unit;
  if (from === to) to = from + unit;
  if (lo >= 0 && from < 0) from = 0;
  const ticks = [];
  for (let v = from; v <= to + unit * 1e-6; v += unit) ticks.push(Number(v.toPrecision(12)));
  return { from, to, ticks };
}

/**
 * Un indicador, una fila por par: punto HPA, punto KEDA y el tramo entre los
 * dos. Los pares con avisos de calidad se dibujan atenuados y no cuentan.
 * @param {string} id
 * @param {Pair[]} pairs
 * @param {number} rowIndex
 * @param {ReturnType<typeof summarize>[number]} summary
 */
export function pairChart(id, pairs, rowIndex, summary) {
  const { row } = summary;
  const points = pairs.map((pair) => ({ pair, hpa: pair.rows[rowIndex].hpa, keda: pair.rows[rowIndex].keda }));
  const all = points.flatMap((p) => [p.hpa, p.keda]).filter((v) => v !== null && Number.isFinite(v));
  const better = row.better === 'higher' ? 'más alto es mejor' : row.better === 'lower' ? 'más bajo es mejor' : 'informativo';
  const caption = `<figcaption><strong>${escapeXml(row.label)}</strong><span>${escapeXml(`${row.group} · ${better}`)}${summary.consistency.text ? ` · <b class="c-${summary.consistency.kind}">${escapeXml(summary.consistency.text)}</b>` : ''}</span></figcaption>`;
  if (all.length === 0) return `<figure class="pairs" id="${id}">${caption}<p class="empty">Sin datos para este indicador.</p></figure>`;

  // Las marcas se eligen en la unidad que se muestra (minutos, si la fila los usa).
  const k = row.unitScale ?? 1;
  const shown = niceRange(Math.min(.../** @type {number[]} */ (all)) / k, Math.max(.../** @type {number[]} */ (all)) / k);
  const range = { from: shown.from * k, to: shown.to * k, ticks: shown.ticks.map((tick) => tick * k) };
  const height = PM.top + ROW_H * points.length + PM.bottom;
  const plot = { x0: PM.left, x1: PW - PM.right, y0: PM.top, y1: height - PM.bottom };
  /** @param {number} v */
  const x = (v) => plot.x0 + ((v - range.from) / (range.to - range.from)) * (plot.x1 - plot.x0);

  /** @type {string[]} */
  const parts = [`<svg viewBox="0 0 ${PW} ${height}" role="img" aria-labelledby="${id}-t">`, `<title id="${id}-t">${escapeXml(row.label)}: HPA y KEDA en cada par</title>`];
  for (const tick of range.ticks) {
    const xx = x(tick).toFixed(1);
    parts.push(`<line x1="${xx}" x2="${xx}" y1="${plot.y0 - 6}" y2="${plot.y1}" class="grid"/>`);
    parts.push(`<text x="${xx}" y="${plot.y1 + 18}" class="tick" text-anchor="middle">${escapeXml(row.format(tick))}</text>`);
  }
  points.forEach((p, i) => {
    const cy = plot.y0 + ROW_H * i + ROW_H / 2;
    const cls = p.pair.valid ? 'prow' : 'prow muted';
    parts.push(`<g class="${cls}">`);
    parts.push(`<text x="${plot.x0 - 14}" y="${cy.toFixed(1)}" class="plabel" text-anchor="end" dominant-baseline="middle">Par ${p.pair.index}${p.pair.valid ? '' : ' (con avisos)'}</text>`);
    if (p.hpa !== null && p.keda !== null) parts.push(`<line x1="${x(p.hpa).toFixed(1)}" x2="${x(p.keda).toFixed(1)}" y1="${cy.toFixed(1)}" y2="${cy.toFixed(1)}" class="span"/>`);
    /** @type {[number | null, string, string][]} */
    const dots = [[p.hpa, '--series-1', 'HPA'], [p.keda, '--series-2', 'KEDA']];
    // La etiqueta de valor va del lado de afuera del tramo, para que no se pisen.
    const left = p.hpa !== null && p.keda !== null && p.hpa > p.keda ? 'KEDA' : 'HPA';
    for (const [value, colorVar, name] of dots) {
      if (value === null) continue;
      const cx = x(value);
      parts.push(`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="6.5" class="pdot" style="fill: var(${colorVar})"><title>${escapeXml(`Par ${p.pair.index} · ${name}: ${row.format(value)}`)}</title></circle>`);
      const onLeft = name === left && p.hpa !== p.keda;
      parts.push(`<text x="${(cx + (onLeft ? -12 : 12)).toFixed(1)}" y="${(cy - 11).toFixed(1)}" class="pvalue" text-anchor="${onLeft ? 'end' : 'start'}">${escapeXml(row.format(value))}</text>`);
    }
    parts.push('</g>');
  });
  parts.push('</svg>');

  const table = `<details><summary>Ver datos</summary><table class="data"><thead><tr><th scope="col">Par</th><th scope="col">Orden</th><th scope="col">HPA</th><th scope="col">KEDA</th><th scope="col">Mejor</th></tr></thead><tbody>${points
    .map((p) => `<tr><th scope="row">${p.pair.index}${p.pair.valid ? '' : ' *'}</th><td>${escapeXml(p.pair.order)}</td><td>${p.hpa === null ? '–' : escapeXml(row.format(p.hpa))}</td><td>${p.keda === null ? '–' : escapeXml(row.format(p.keda))}</td><td>${escapeXml(verdict(p.pair.rows[rowIndex]))}</td></tr>`)
    .join('')}</tbody></table></details>`;
  return `<figure class="pairs" id="${id}">${caption}${parts.join('')}${table}</figure>`;
}

// ── Informe ────────────────────────────────────────────────────────────────

/**
 * @param {ReturnType<typeof summarize>[number]['hpa']} stats
 * @param {Row} row
 */
function statCell(stats, row) {
  if (stats.median === null) return '–';
  const range = stats.min !== null && stats.max !== null && stats.min !== stats.max ? `<small>${escapeXml(row.format(stats.min))} – ${escapeXml(row.format(stats.max))}</small>` : '';
  return `${escapeXml(row.format(stats.median))}${range}`;
}

/**
 * Avisos de la serie completa: pares con problemas de datos, corridas fuera de
 * la serie y diferencias de configuración.
 * @param {Pair[]} pairs
 * @param {{ excluded: { id: string, reason: string }[], leftover: string | null, differences: string[] }} context
 */
export function seriesNotes(pairs, context) {
  /** @type {string[]} */
  const notes = [];
  const valid = pairs.filter((pair) => pair.valid).length;
  if (valid < MIN_PAIRS) notes.push(`Hay ${valid} par(es) válido(s) y hacen falta al menos ${MIN_PAIRS} para afirmar una diferencia. Lo que sigue describe estas corridas, no permite concluir.`);
  if (context.differences.length > 0) notes.push(`Las corridas no comparten la configuración (${context.differences.join(', ')}). La serie no es comparable: hay que repetirla con config/experimento.env congelado.`);
  for (const pair of pairs) {
    for (const item of pair.warnings) notes.push(`Par ${pair.index}${item.blocking ? ' (no cuenta)' : ''}: ${item.text}`);
  }
  if (context.leftover) notes.push(`La corrida ${context.leftover} quedó sin pareja y no entra en la serie.`);
  for (const run of context.excluded) notes.push(`Excluida: ${run.id}${run.reason ? ` (${run.reason})` : ''}.`);
  return notes;
}

/**
 * @param {Pair[]} pairs
 * @param {{ phases: { name: string, label: string, start: number, end: number }[], totalSeconds: number, generatedAt: string, excluded: { id: string, reason: string }[], leftover: string | null, differences: string[] }} context
 */
export function renderSeriesHtml(pairs, context) {
  const summary = summarize(pairs);
  const notes = seriesNotes(pairs, context);
  const valid = pairs.filter((pair) => pair.valid).length;

  const rowsHtml = [];
  let group = '';
  for (const item of summary) {
    if (item.row.group !== group) {
      group = item.row.group;
      rowsHtml.push(`<tr class="group"><th colspan="4" scope="colgroup">${escapeXml(group)}</th></tr>`);
    }
    rowsHtml.push(`<tr><th scope="row">${escapeXml(item.row.label)}</th><td>${statCell(item.hpa, item.row)}</td><td>${statCell(item.keda, item.row)}</td><td class="verdict c-${item.consistency.kind}">${escapeXml(item.consistency.text)}</td></tr>`);
  }

  const headline = HEADLINE_KEYS.map((key) => summary.findIndex((item) => item.row.key === key))
    .filter((index) => index >= 0)
    .map((index) => pairChart(`p-${summary[index].row.key}`, pairs, index, summary[index]));

  /** @param {Kpis} k @param {number} n */
  const runName = (k, n) => `${k.strategy.toUpperCase()} ${n}`;
  const overlay = (/** @type {string} */ id, /** @type {string} */ title, /** @type {string} */ subtitle, /** @type {string} */ unit, /** @type {(k: Kpis) => { t: number, v: number }[]} */ get, /** @type {any} */ options = {}) => {
    /** @type {import('./svg.mjs').ChartSeries[]} */
    const series = pairs.filter((pair) => pair.valid).flatMap((pair) => [
      { name: runName(pair.hpa, pair.index), colorVar: '--series-1', points: get(pair.hpa), step: options.step },
      { name: runName(pair.keda, pair.index), colorVar: '--series-2', points: get(pair.keda), step: options.step },
    ]);
    if (options.reference) series.push({ name: options.reference.name, colorVar: '--reference', points: options.reference.points, step: options.step, reference: true });
    return lineChart({ id, title, subtitle, unit, series, phases: context.phases, xMax: context.totalSeconds, yMax: options.yMax, decimals: options.decimals, integer: options.integer });
  };
  const first = pairs.find((pair) => pair.valid) ?? pairs[0];
  const overlays = first
    ? [
        overlay('s-replicas', 'Réplicas listas de order-service, todas las corridas', 'Si cada estrategia se comporta igual en todas sus corridas, sus líneas van juntas. Azul: HPA · naranja: KEDA · gris: réplicas ideales.', 'réplicas', (k) => k.chart.orderReady, {
          step: true,
          integer: true,
          reference: { name: 'Ideal', points: first.hpa.chart.orderNeeded },
        }),
        overlay('s-slo', 'Transacciones dentro del SLO, todas las corridas', `Porcentaje de órdenes que respondieron 2xx en ≤ ${first.hpa.overall.sloLatencyMs} ms, en ventanas móviles de 20 s.`, '%', (k) => k.chart.goodRatio.map((p) => ({ t: p.t, v: p.v * 100 })), { yMax: 100, decimals: 1 }),
      ]
    : [];

  const pairList = pairs
    .map((pair) => `<li><b>Par ${pair.index}</b> · ${escapeXml(pair.order)} · HPA <code>${escapeXml(pair.hpa.runId)}</code> · KEDA <code>${escapeXml(pair.keda.runId)}</code>${pair.valid ? '' : ' · <em>con avisos de calidad: no cuenta</em>'}</li>`)
    .join('');

  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HPA vs KEDA — serie de ${pairs.length} pares</title>
<style>
${CSS}
${SERIES_CSS}
</style>
</head>
<body>
<main class="viz-root">
<header>
  <h1>HPA vs KEDA, ${valid} ${valid === 1 ? 'par válido' : 'pares válidos'}</h1>
  <p class="lede">Una corrida no es una medición. Cada par enfrenta a las dos estrategias con la misma demanda y la misma configuración; una diferencia cuenta solo si va en la misma dirección en todos los pares válidos.</p>
  <ul class="pairlist">${pairList}</ul>
  <p class="meta">Generado ${escapeXml(context.generatedAt)}</p>
</header>
${notes.length > 0 ? `<section class="notes"><h2>Antes de leer los números</h2><ul>${notes.map((note) => `<li>${escapeXml(note)}</li>`).join('')}</ul></section>` : ''}
<section>
  <h2>Lo que se sostiene</h2>
  <table class="kpi">
    <thead><tr><th scope="col">Indicador</th><th scope="col">HPA<small>mediana · rango</small></th><th scope="col">KEDA<small>mediana · rango</small></th><th scope="col">Entre pares</th></tr></thead>
    <tbody>
${rowsHtml.join('\n')}
    </tbody>
  </table>
  <p class="foot">En cada par, «mejor» es empate (≈) cuando la diferencia es menor al 5 % o cae dentro del error de muestreo; en los porcentajes, cuando es menor a 0,05 puntos. «Se sostiene» exige el mismo ganador en todos los pares válidos y al menos ${MIN_PAIRS} pares. Con tan pocas repeticiones no hay intervalos de confianza: lo que se mide es la consistencia de la dirección.</p>
</section>
<section>
  <h2>Par a par</h2>
  <p class="foot"><span class="swatch" style="background: var(--series-1)"></span>HPA <span class="swatch" style="background: var(--series-2)"></span>KEDA. Cada fila es un par; el tramo gris es la diferencia entre las dos estrategias en ese par.</p>
${headline.join('\n')}
</section>
<section>
  <h2>Todas las corridas en el tiempo</h2>
${overlays.join('\n')}
</section>
</main>
<script>
${HOVER_SCRIPT}
</script>
</body>
</html>
`;
}

/**
 * @param {Pair[]} pairs
 * @param {{ excluded: { id: string, reason: string }[], leftover: string | null, differences: string[] }} context
 */
export function renderSeriesMarkdown(pairs, context) {
  const summary = summarize(pairs);
  /** @type {string[]} */
  const out = ['# HPA vs KEDA — serie de corridas', ''];
  for (const pair of pairs) out.push(`- Par ${pair.index} (${pair.order}): HPA \`${pair.hpa.runId}\`, KEDA \`${pair.keda.runId}\`${pair.valid ? '' : ' — con avisos de calidad, no cuenta'}`);
  out.push('');
  const notes = seriesNotes(pairs, context);
  if (notes.length > 0) {
    out.push('## Antes de leer los números', '');
    for (const note of notes) out.push(`- ${note}`);
    out.push('');
  }
  out.push('## Lo que se sostiene', '', `| Indicador | HPA (mediana) | KEDA (mediana) | ${pairs.map((pair) => `Par ${pair.index}`).join(' | ')} | Entre pares |`, `|---|---:|---:|${pairs.map(() => ':---:').join('|')}|---|`);
  summary.forEach((item, index) => {
    const med = (/** @type {number | null} */ v) => (v === null ? '–' : item.row.format(v));
    const perPair = pairs.map((pair) => (pair.valid ? verdict(pair.rows[index]) || '–' : '*'));
    out.push(`| ${item.row.label} | ${med(item.hpa.median)} | ${med(item.keda.median)} | ${perPair.join(' | ')} | ${item.consistency.text} |`);
  });
  out.push('', `«Se sostiene» exige el mismo ganador en todos los pares válidos y al menos ${MIN_PAIRS} pares. \`*\` = par con avisos de calidad, no cuenta.`, '');
  out.push('## Por par', '', `| Indicador | ${pairs.map((pair) => `Par ${pair.index} HPA | Par ${pair.index} KEDA`).join(' | ')} |`, `|---|${pairs.map(() => '---:|---:').join('|')}|`);
  summary.forEach((item, index) => {
    const cells = pairs.flatMap((pair) => [pair.rows[index].hpa, pair.rows[index].keda].map((v) => (v === null ? '–' : item.row.format(v))));
    out.push(`| ${item.row.label} | ${cells.join(' | ')} |`);
  });
  out.push('');
  return out.join('\n');
}

const SERIES_CSS = `
.pairlist { margin: 8px 0; padding-left: 18px; font-size: 13px; color: var(--text-secondary); }
.pairlist li { margin: 2px 0; }
td.verdict { text-align: left; font-size: 13px; }
.c-holds { color: var(--text-primary); font-weight: 600; }
.c-mixed, .c-few, .c-missing, .c-tie { color: var(--text-secondary); font-weight: 400; }
figure.pairs { margin: 30px 0 0; }
figure.pairs svg { display: block; width: 100%; height: auto; overflow: visible; margin-top: 6px; }
figure.pairs b { font-weight: 600; }
.plabel { fill: var(--text-secondary); font-size: 13px; }
.pvalue { fill: var(--text-primary); font-size: 12px; font-variant-numeric: tabular-nums; }
.span { stroke: var(--axis); stroke-width: 3; stroke-linecap: round; }
.pdot { stroke: var(--surface-1); stroke-width: 2; }
.prow.muted { opacity: .35; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin: 0 4px 0 10px; vertical-align: -1px; }
.swatch:first-child { margin-left: 0; }
.legend { flex-wrap: wrap; row-gap: 4px; }
.key { white-space: nowrap; }
`;

