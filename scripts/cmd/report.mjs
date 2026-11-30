// @ts-check
// make report — compara una corrida HPA con una KEDA.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../lib/env.mjs';
import { LabError, log, stamp } from '../lib/sh.mjs';
import { computeKpis } from '../report/kpis.mjs';
import { comparisonRows, renderHtml, renderMarkdown, verdict, warnings } from '../report/render.mjs';
import { MIN_PAIRS, buildPairs, chronological, configDifferences, pairRuns, renderSeriesHtml, renderSeriesMarkdown, summarize } from '../report/serie.mjs';
import { loadRun } from './run.mjs';

const RESULTS = join(ROOT, 'results');

/** Corrida más reciente cuyo id empieza por `prefix-` y que terminó de exportar. */
function latest(/** @type {string} */ prefix) {
  if (!existsSync(RESULTS)) return null;
  const candidates = readdirSync(RESULTS)
    .filter((name) => name.startsWith(`${prefix}-`) && existsSync(join(RESULTS, name, 'meta.json')) && existsSync(join(RESULTS, name, 'series.json')))
    .sort();
  return candidates.length > 0 ? candidates[candidates.length - 1] : null;
}

/**
 * @param {string | undefined} hpaId
 * @param {string | undefined} kedaId
 */
export async function report(hpaId, kedaId) {
  const hpaRun = hpaId ?? latest('hpa');
  const kedaRun = kedaId ?? latest('keda');
  if (!hpaRun || !kedaRun) {
    throw new LabError(`Hace falta una corrida de cada estrategia en results/ (encontré HPA: ${hpaRun ?? 'ninguna'}, KEDA: ${kedaRun ?? 'ninguna'}). Lanza make run-hpa y make run-keda.`);
  }
  for (const id of [hpaRun, kedaRun]) {
    if (!existsSync(join(RESULTS, id, 'meta.json'))) throw new LabError(`No existe results/${id}/meta.json`);
  }
  const hpa = loadRun(join(RESULTS, hpaRun));
  const keda = loadRun(join(RESULTS, kedaRun));
  if (hpa.meta.strategy !== 'hpa' || keda.meta.strategy !== 'keda') throw new LabError('El primer id debe ser una corrida HPA y el segundo una KEDA.');

  // Dos corridas solo son comparables si se hicieron con los mismos parámetros.
  const shared = ['RPS_BASE', 'RPS_PLATEAU', 'RPS_SPIKE', 'T_WARMUP', 'T_RAMP', 'T_PLATEAU', 'T_SPIKE_RISE', 'T_SPIKE', 'T_SPIKE_FALL', 'T_COOLDOWN', 'ORDER_MIN_REPLICAS', 'ORDER_MAX_REPLICAS', 'MAKELINE_MIN_REPLICAS', 'MAKELINE_MAX_REPLICAS', 'SLO_LATENCY_MS', 'SCALE_UP_PERCENT', 'SCALE_UP_PODS', 'SCALE_DOWN_STABILIZATION_SECONDS'];
  const different = shared.filter((key) => hpa.meta.config[key] !== keda.meta.config[key]);
  if (different.length > 0) log.warn(`Las corridas difieren en: ${different.join(', ')}. La comparación no es limpia; lo ideal es repetir con la misma configuración.`);

  const kHpa = computeKpis(hpa);
  const kKeda = computeKpis(keda);
  const outDir = join(RESULTS, `comparacion-${stamp()}`);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'informe.md'), renderMarkdown(kHpa, kKeda));
  writeFileSync(
    join(outDir, 'informe.html'),
    renderHtml(kHpa, kKeda, { phases: hpa.meta.profile.phases, totalSeconds: hpa.meta.profile.totalSeconds, generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC', config: hpa.meta.config }),
  );
  /** @param {any} k */
  const lean = (k) => ({ ...k, chart: undefined });
  writeFileSync(join(outDir, 'indicadores.json'), JSON.stringify({ hpa: lean(kHpa), keda: lean(kKeda) }, null, 2));

  log.step(`HPA (${hpaRun}) vs KEDA (${kedaRun})`);
  for (const note of warnings(kHpa, kKeda)) log.warn(note);
  let group = '';
  for (const row of comparisonRows(kHpa, kKeda)) {
    if (row.group !== group) {
      group = row.group;
      console.log(`\n  ${group}`);
    }
    const a = row.hpa === null ? '–' : row.format(row.hpa);
    const b = row.keda === null ? '–' : row.format(row.keda);
    console.log(`    ${row.label.padEnd(46).slice(0, 46)}  HPA ${a.padStart(10)}   KEDA ${b.padStart(10)}   ${verdict(row)}`);
  }
  console.log('');
  log.ok(`Informe: ${join('results', `comparacion-${outDir.split('comparacion-')[1]}`, 'informe.html')} (ábrelo en el navegador) e informe.md`);
}

/** Archivo que saca a una corrida de la serie; su contenido es el motivo. */
export const EXCLUDE_MARK = 'EXCLUIDA';

/**
 * make report-serie — ¿la conclusión se sostiene entre pares?
 * Sin ids, toma todas las corridas HPA y KEDA completas de results/, en orden
 * cronológico, salvo las que tengan el archivo EXCLUIDA. Con ids, usa esas y en
 * ese orden. En los dos casos los pares son corridas consecutivas.
 * @param {string[]} ids
 */
export async function reportSeries(ids) {
  const complete = (/** @type {string} */ id) => existsSync(join(RESULTS, id, 'meta.json')) && existsSync(join(RESULTS, id, 'series.json'));
  /** @type {{ id: string, reason: string }[]} */
  const excluded = [];
  let chosen = ids;
  if (chosen.length === 0) {
    const all = existsSync(RESULTS) ? chronological(readdirSync(RESULTS).filter((name) => /^(hpa|keda)-/.test(name) && complete(name))) : [];
    chosen = [];
    for (const id of all) {
      const mark = join(RESULTS, id, EXCLUDE_MARK);
      if (existsSync(mark)) excluded.push({ id, reason: readFileSync(mark, 'utf8').trim() });
      else chosen.push(id);
    }
  }
  for (const id of chosen) if (!complete(id)) throw new LabError(`results/${id} no tiene meta.json y series.json: no terminó de exportar.`);
  const runs = chosen.map((id) => ({ id, run: loadRun(join(RESULTS, id)) }));
  for (const { id, run } of runs) if (!['hpa', 'keda'].includes(run.meta.strategy)) throw new LabError(`${id} no es una corrida HPA ni KEDA.`);

  let paired;
  try {
    paired = pairRuns(runs.map(({ id, run }) => ({ id, strategy: run.meta.strategy })));
  } catch (error) {
    throw new LabError(/** @type {Error} */ (error).message);
  }
  if (paired.pairs.length === 0) throw new LabError('Hace falta al menos un par (una corrida HPA y una KEDA consecutivas) en results/.');

  const byId = new Map(runs.map(({ id, run }) => [id, run]));
  const pairs = buildPairs(paired.pairs.map((pair) => ({ hpa: computeKpis(/** @type {any} */ (byId.get(pair.hpa))), keda: computeKpis(/** @type {any} */ (byId.get(pair.keda))), order: pair.order })));
  const inSeries = paired.pairs.flatMap((pair) => [pair.hpa, pair.keda]);
  const differences = configDifferences(inSeries.map((id) => /** @type {any} */ (byId.get(id)).meta.config));
  const firstRun = /** @type {any} */ (byId.get(inSeries[0]));
  const context = {
    phases: firstRun.meta.profile.phases,
    totalSeconds: firstRun.meta.profile.totalSeconds,
    generatedAt: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
    excluded,
    leftover: paired.leftover,
    differences,
  };

  const outDir = join(RESULTS, `serie-${stamp()}`);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'informe.html'), renderSeriesHtml(pairs, context));
  writeFileSync(join(outDir, 'informe.md'), renderSeriesMarkdown(pairs, context));
  const summary = summarize(pairs);
  writeFileSync(
    join(outDir, 'indicadores.json'),
    JSON.stringify({ pairs: pairs.map((pair) => ({ index: pair.index, order: pair.order, hpa: pair.hpa.runId, keda: pair.keda.runId, valid: pair.valid, warnings: pair.warnings })), summary: summary.map((item) => ({ label: item.row.label, hpa: item.hpa, keda: item.keda, verdicts: item.verdicts, consistency: item.consistency })), context: { ...context, phases: undefined } }, null, 2),
  );

  const valid = pairs.filter((pair) => pair.valid).length;
  log.step(`Serie: ${pairs.length} par(es), ${valid} válido(s)`);
  for (const pair of pairs) console.log(`    Par ${pair.index}  ${pair.order.padEnd(13)}  HPA ${pair.hpa.runId}  KEDA ${pair.keda.runId}${pair.valid ? '' : '  ← con avisos, no cuenta'}`);
  if (differences.length > 0) log.warn(`Las corridas difieren en: ${differences.join(', ')}. La serie no es comparable.`);
  if (paired.leftover) log.warn(`${paired.leftover} quedó sin pareja.`);
  if (valid < MIN_PAIRS) log.warn(`Hacen falta al menos ${MIN_PAIRS} pares válidos para concluir.`);
  console.log('');
  for (const item of summary) {
    if (item.consistency.kind === 'info') continue;
    console.log(`    ${item.row.label.padEnd(46).slice(0, 46)}  ${item.consistency.text}`);
  }
  console.log('');
  log.ok(`Informe: ${join('results', `serie-${outDir.split('serie-')[1]}`, 'informe.html')} e informe.md`);
}
