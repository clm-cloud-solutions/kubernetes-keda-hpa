// @ts-check
// Pruebas del informe de serie (¿la conclusión se sostiene entre pares?).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeKpis } from '../report/kpis.mjs';
import { warningItems } from '../report/render.mjs';
import { HEADLINE_KEYS, MIN_PAIRS, buildPairs, chronological, configDifferences, consistency, median, niceRange, pairRuns, renderSeriesHtml, renderSeriesMarkdown, summarize } from '../report/serie.mjs';
import { syntheticRun } from './synthetic.mjs';

/** @param {'hpa' | 'keda'} strategy @param {string} runId */
function run(strategy, runId) {
  const r = syntheticRun(strategy);
  r.meta.runId = runId;
  return r;
}

const CONTEXT = { generatedAt: '2026-11-30 12:00 UTC', excluded: [], leftover: null, differences: [] };

test('pairRuns: con orden alternado, los pares son corridas consecutivas', () => {
  const { pairs, leftover } = pairRuns([
    { id: 'hpa-1', strategy: 'hpa' },
    { id: 'keda-1', strategy: 'keda' },
    { id: 'keda-2', strategy: 'keda' },
    { id: 'hpa-2', strategy: 'hpa' },
    { id: 'hpa-3', strategy: 'hpa' },
    { id: 'keda-3', strategy: 'keda' },
  ]);
  assert.deepEqual(pairs, [
    { hpa: 'hpa-1', keda: 'keda-1', order: 'HPA → KEDA' },
    { hpa: 'hpa-2', keda: 'keda-2', order: 'KEDA → HPA' },
    { hpa: 'hpa-3', keda: 'keda-3', order: 'HPA → KEDA' },
  ]);
  assert.equal(leftover, null);
});

test('chronological: ordena por la marca de tiempo, no por el nombre', () => {
  // Alfabéticamente, hpa-* queda antes que keda-* y los pares salen mal.
  const ids = ['keda-20261130-150032', 'hpa-20261130-154821', 'hpa-20261130-143451', 'keda-20261130-152428'];
  assert.deepEqual(chronological(ids), ['hpa-20261130-143451', 'keda-20261130-150032', 'keda-20261130-152428', 'hpa-20261130-154821']);
  const { pairs } = pairRuns(chronological(ids).map((id) => ({ id, strategy: id.split('-')[0] })));
  assert.deepEqual(pairs.map((p) => p.order), ['HPA → KEDA', 'KEDA → HPA']);
});

test('pairRuns: dos corridas de la misma estrategia seguidas rompen la serie', () => {
  assert.throws(() => pairRuns([{ id: 'hpa-1', strategy: 'hpa' }, { id: 'hpa-2', strategy: 'hpa' }]), /las dos HPA/);
});

test('pairRuns: una corrida sin pareja queda fuera y se informa', () => {
  const { pairs, leftover } = pairRuns([{ id: 'hpa-1', strategy: 'hpa' }, { id: 'keda-1', strategy: 'keda' }, { id: 'keda-2', strategy: 'keda' }]);
  assert.equal(pairs.length, 1);
  assert.equal(leftover, 'keda-2');
});

test('consistency: se sostiene solo con el mismo ganador en todos los pares y suficientes pares', () => {
  assert.equal(consistency('lower', ['KEDA', 'KEDA', 'KEDA']).kind, 'holds');
  assert.equal(consistency('lower', ['KEDA', 'KEDA', 'KEDA']).winner, 'KEDA');
  assert.equal(consistency('lower', ['KEDA', '≈', 'KEDA']).kind, 'mixed');
  assert.equal(consistency('lower', ['KEDA', 'HPA', 'KEDA']).kind, 'mixed');
  assert.equal(consistency('lower', ['≈', '≈', '≈']).kind, 'tie');
  assert.equal(consistency('lower', ['KEDA', 'KEDA']).kind, 'few');
  assert.equal(consistency('lower', ['KEDA', '', 'KEDA']).kind, 'missing');
  assert.equal(consistency('info', ['', '', '']).kind, 'info');
  assert.equal(MIN_PAIRS, 3);
});

test('median y niceRange', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
  const r = niceRange(0.953, 0.998);
  assert.ok(r.from <= 0.953 && r.to >= 0.998);
  assert.ok(r.from >= 0, 'no baja de cero si los datos no son negativos');
  assert.ok(r.ticks.length >= 3 && r.ticks.length <= 8);
  assert.deepEqual(niceRange(0, 0), { from: 0, to: 1, ticks: [0, 1] });
  const flat = niceRange(120, 120);
  assert.ok(flat.from <= 120 && flat.to > 120);
});

test('las transacciones malas se separan en lentas y con error', () => {
  const k = computeKpis(run('hpa', 'hpa-1'));
  assert.equal(k.overall.bad, k.overall.slow + k.overall.failed + Math.max(0, k.overall.tx - k.overall.ok - k.overall.failed));
  assert.equal(k.overall.slow, k.overall.ok - k.overall.good);
  const rafaga = k.phases.find((p) => p.name === 'rafaga');
  assert.ok(rafaga && rafaga.slow === rafaga.ok - rafaga.good);
  const pairs = buildPairs([{ hpa: k, keda: computeKpis(run('keda', 'keda-1')), order: 'HPA → KEDA' }]);
  for (const key of ['slow', 'failed', 'slow-rafaga', 'failed-rafaga']) assert.ok(pairs[0].rows.some((r) => r.key === key), `falta la fila ${key}`);
});

test('descartes de k6: bloquean solo a partir del 1 % de la demanda', () => {
  const hpa = computeKpis(run('hpa', 'hpa-1'));
  const few = computeKpis(run('keda', 'keda-1'));
  few.dataQuality.droppedIterations = Math.round(few.overall.tx * 0.0005);
  assert.ok(warningItems(hpa, few).some((w) => !w.blocking && /no cambia la comparación/.test(w.text)));
  const many = computeKpis(run('keda', 'keda-2'));
  many.dataQuality.droppedIterations = Math.round(many.overall.tx * 0.05);
  assert.ok(warningItems(hpa, many).some((w) => w.blocking && /demanda real fue menor/.test(w.text)));
});

test('pairChart: las marcas del eje van en la unidad que se muestra', async () => {
  const { pairChart } = await import('../report/serie.mjs');
  const pairs = buildPairs([1, 2, 3].map((n) => {
    const hpa = computeKpis(run('hpa', `hpa-${n}`));
    hpa.efficiency.order.replicaSeconds = 4800 + 200 * n; // 80 a 90 réplicas·minuto
    return { hpa, keda: computeKpis(run('keda', `keda-${n}`)), order: 'HPA → KEDA' };
  }));
  const summary = summarize(pairs);
  const index = summary.findIndex((item) => item.row.key === 'replica-min');
  const svg = pairChart('x', pairs, index, summary[index]);
  const ticks = [...svg.matchAll(/class="tick" text-anchor="middle">([^<]+)</g)].map((m) => m[1]);
  assert.ok(ticks.length >= 3);
  for (const tick of ticks) assert.match(tick, /^\d+,0$/, `marca no redonda: ${tick}`);
});

test('configDifferences: lista las claves que no coinciden', () => {
  assert.deepEqual(configDifferences([{ A: '1', B: '2' }, { A: '1', B: '3' }, { A: '1' }]), ['B']);
  assert.deepEqual(configDifferences([{ A: '1' }, { A: '1' }]), []);
});

test('warningItems: la calidad de datos bloquea; el techo de réplicas no', () => {
  const hpa = computeKpis(run('hpa', 'hpa-1'));
  const broken = run('keda', 'keda-1');
  broken.series.k6_tx_cum = [];
  const items = warningItems(hpa, computeKpis(broken));
  assert.ok(items.some((item) => item.blocking && /faltan series/.test(item.text)));
  const capped = computeKpis(run('hpa', 'hpa-2'));
  capped.efficiency.order.maxReplicas = Number(capped.config.ORDER_MAX_REPLICAS);
  const ceiling = warningItems(capped, computeKpis(run('keda', 'keda-2')));
  assert.ok(ceiling.some((item) => !item.blocking && /máximo de réplicas/.test(item.text)));
});

test('serie de 3 pares sintéticos: informe completo y sin valores rotos', () => {
  const input = [1, 2, 3].map((n) => ({ hpa: computeKpis(run('hpa', `hpa-${n}`)), keda: computeKpis(run('keda', `keda-${n}`)), order: n === 2 ? 'KEDA → HPA' : 'HPA → KEDA' }));
  const pairs = buildPairs(input);
  assert.equal(pairs.filter((pair) => pair.valid).length, 3);
  const summary = summarize(pairs);
  for (const key of HEADLINE_KEYS) assert.ok(summary.some((item) => item.row.key === key), `falta la fila ${key}`);
  // Los tres pares son idénticos: toda fila comparable o se sostiene o es empate.
  for (const item of summary) assert.ok(['holds', 'tie', 'info', 'missing'].includes(item.consistency.kind), `${item.row.label}: ${item.consistency.kind}`);

  const profile = input[0].hpa;
  const html = renderSeriesHtml(pairs, { ...CONTEXT, phases: syntheticRun('hpa').meta.profile.phases, totalSeconds: syntheticRun('hpa').meta.profile.totalSeconds });
  assert.ok(profile);
  for (const key of HEADLINE_KEYS) assert.match(html, new RegExp(`id="p-${key}"`));
  assert.match(html, /id="s-replicas"/);
  assert.match(html, /id="s-slo"/);
  // El script de interacción usa `Infinity` a propósito: se revisa todo lo demás.
  assert.doesNotMatch(html.replace(/<script>[\s\S]*?<\/script>/g, ''), /NaN|undefined|Infinity/);
  assert.doesNotMatch(html, /Antes de leer los números/);

  const md = renderSeriesMarkdown(pairs, CONTEXT);
  assert.match(md, /\| Par 1 \| Par 2 \| Par 3 \|/);
  assert.doesNotMatch(md, /NaN|undefined/);
});

test('serie: un par con avisos de calidad no cuenta y la conclusión queda en suspenso', () => {
  const broken = run('keda', 'keda-2');
  broken.series.k6_tx_cum = [];
  const pairs = buildPairs([
    { hpa: computeKpis(run('hpa', 'hpa-1')), keda: computeKpis(run('keda', 'keda-1')), order: 'HPA → KEDA' },
    { hpa: computeKpis(run('hpa', 'hpa-2')), keda: computeKpis(broken), order: 'KEDA → HPA' },
    { hpa: computeKpis(run('hpa', 'hpa-3')), keda: computeKpis(run('keda', 'keda-3')), order: 'HPA → KEDA' },
  ]);
  assert.deepEqual(pairs.map((pair) => pair.valid), [true, false, true]);
  const summary = summarize(pairs);
  for (const item of summary) {
    if (item.consistency.kind === 'info') continue;
    assert.equal(item.verdicts.length, 2);
    assert.ok(['few', 'missing'].includes(item.consistency.kind));
  }
  const html = renderSeriesHtml(pairs, { ...CONTEXT, phases: syntheticRun('hpa').meta.profile.phases, totalSeconds: syntheticRun('hpa').meta.profile.totalSeconds });
  assert.match(html, /Antes de leer los números/);
  assert.match(html, /Par 2 \(no cuenta\)/);
  assert.match(html, /Hay 2 par\(es\) válido\(s\)/);
});
