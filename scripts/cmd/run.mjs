// @ts-check
// make run-hpa / run-keda / smoke / calibrate
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, int, loadConfig } from '../lib/env.mjs';
import { buildQueries } from '../lib/queries.mjs';
import { executeRun } from '../lib/runner.mjs';
import { LabError, log, stamp } from '../lib/sh.mjs';
import { STRATEGIES } from '../lib/strategies.mjs';
import { analyzeCalibration } from '../report/calibration.mjs';
import { renderCalibrationMarkdown, renderSuggestedEnv } from '../report/calibration-render.mjs';
import { computeKpis } from '../report/kpis.mjs';
import { formatInteger as whole, formatNumber } from '../report/svg.mjs';

/** Porcentaje con coma decimal. @param {number} ratio @param {number} digits */
const percent = (ratio, digits) => `${(ratio * 100).toLocaleString('es', { minimumFractionDigits: digits, maximumFractionDigits: digits })} %`;

/**
 * @param {string} dir
 * @returns {import('../report/kpis.mjs').Run}
 */
export function loadRun(dir) {
  const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
  const series = JSON.parse(readFileSync(join(dir, 'series.json'), 'utf8'));
  return { meta, series };
}

/** @param {string | undefined} strategy */
export async function runStrategy(strategy) {
  if (!strategy || !STRATEGIES.includes(/** @type {any} */ (strategy))) throw new LabError('Uso: node scripts/lab.mjs run <hpa|keda>');
  const { lab, exp } = loadConfig();
  const name = /** @type {'hpa' | 'keda'} */ (strategy);
  const dir = await executeRun({
    runId: `${name}-${stamp()}`,
    strategy: name,
    mode: 'compras',
    exp,
    lab,
    replicas: { order: int(exp, 'ORDER_MIN_REPLICAS'), makeline: int(exp, 'MAKELINE_MIN_REPLICAS') },
    title: name === 'hpa' ? 'Escenario A — HPA (señal: recursos del pod)' : 'Escenario B — KEDA (señal: demanda)',
  });
  printSummary(dir);
  const other = name === 'hpa' ? 'keda' : 'hpa';
  log.info(`Cuando tengas también la corrida de ${other.toUpperCase()}: make report`);
}

/** Prueba corta sin autoscaler para validar toda la cadena de medición. */
export async function smoke() {
  const { lab, exp } = loadConfig();
  const quick = {
    ...exp,
    RPS_BASE: '10',
    RPS_PLATEAU: '20',
    RPS_SPIKE: '30',
    T_WARMUP: '20s',
    T_RAMP: '20s',
    T_PLATEAU: '20s',
    T_SPIKE_RISE: '5s',
    T_SPIKE: '20s',
    T_SPIKE_FALL: '5s',
    T_COOLDOWN: '20s',
    SETTLE_SECONDS: '20',
    LOAD_PREALLOCATED_VUS: '50',
    LOAD_MAX_VUS: '300',
  };
  const runId = `smoke-${stamp()}`;
  const dir = await executeRun({
    runId,
    strategy: 'ninguna',
    mode: 'compras',
    exp: quick,
    lab,
    replicas: { order: int(exp, 'ORDER_MIN_REPLICAS'), makeline: int(exp, 'MAKELINE_MIN_REPLICAS') },
    title: 'Prueba de humo — 2 minutos, carga mínima, sin autoscaler',
  });

  log.step('¿Llegó cada métrica?');
  const run = loadRun(dir);
  const queries = buildQueries(runId);
  let missing = 0;
  for (const [name, def] of Object.entries(queries)) {
    const has = (run.series[name] ?? []).some((entry) => entry.values.length > 0);
    if (has) log.ok(`${name} — ${def.help}`);
    else if (def.optional) log.info(`· ${name} vacía (opcional) — ${def.help}`);
    else {
      missing += 1;
      log.err(`${name} VACÍA — ${def.help}`);
    }
  }
  const kpis = computeKpis(run);
  log.step('Resultado');
  log.info(`Transacciones: ${whole(kpis.overall.tx)} · buenas: ${kpis.overall.goodRatio === null ? '–' : percent(kpis.overall.goodRatio, 1)} · cola máx: ${kpis.queue.max === null ? '–' : whole(kpis.queue.max)}`);
  if (missing > 0) {
    throw new LabError(
      `${missing} métrica(s) obligatoria(s) sin datos. No lances las corridas largas todavía.\n` +
        '  Pistas: hubble_* vacías → revisa la política L7 (kubectl -n tienda get cnp) y `kubectl -n kube-system exec ds/cilium -- hubble observe -t l7 --last 5`;\n' +
        '  k6_* vacías → mira results/' + runId + '/k6.log; rabbitmq/kube_* vacías → Prometheus → Status → Targets.',
    );
  }
  log.ok('La cadena de medición funciona de punta a punta.');
  log.info('En KubeBolt ya deberías ver el tráfico de la tienda en el mapa y en Reliability.');
  log.info('Siguiente paso: make calibrate');
}

/** Análisis de carga: escalera con réplicas fijas y sin autoscaler. */
export async function calibrate() {
  const { lab, exp } = loadConfig();
  const runId = `cal-${stamp()}`;
  const dir = await executeRun({
    runId,
    strategy: 'ninguna',
    mode: 'calibracion',
    exp,
    lab,
    replicas: { order: int(exp, 'CAL_ORDER_REPLICAS'), makeline: int(exp, 'CAL_MAKELINE_REPLICAS') },
    title: `Análisis de carga — escalera ${exp.CAL_STEPS_RPS} tx/s, réplicas fijas`,
  });

  const analysis = analyzeCalibration(loadRun(dir));
  writeFileSync(join(dir, 'analisis-de-carga.json'), JSON.stringify(analysis, null, 2));
  writeFileSync(join(dir, 'analisis-de-carga.md'), renderCalibrationMarkdown(analysis));
  writeFileSync(join(ROOT, 'config/experimento.sugerido.env'), renderSuggestedEnv(analysis, new Date().toISOString()));

  log.step('Análisis de carga');
  for (const service of [analysis.order, analysis.makeline]) {
    log.info(`${service.container}`);
    log.info(`  codo: ${service.knee ? `${formatNumber(service.knee.perPodRate ?? NaN, 1)} ${service.unit} por pod` : 'sin determinar'}${service.reachedSaturation ? '' : ' (no saturó)'}`);
    log.info(`  métrica recomendada para el HPA: ${service.recommendation.metric}${service.recommendation.confident ? '' : ' (con reservas)'}`);
    for (const reason of service.recommendation.reasons) log.info(`    · ${reason}`);
    log.info(`  punto de operación: ${service.operatingRate === null ? 'sin estimar' : `${formatNumber(service.operatingRate, 1)} ${service.unit} por pod`}`);
  }
  for (const other of analysis.others.filter((item) => item.tight)) log.warn(`${other.container} va justo de recursos: súbele CPU o memoria antes del experimento.`);
  log.step('Sugerencias');
  for (const [key, value] of Object.entries(analysis.suggestions.values)) log.info(`${key}=${value}`);
  for (const note of analysis.suggestions.notes) log.info(note);
  for (const warning of analysis.suggestions.warnings) log.warn(warning);
  log.ok(`Detalle: results/${runId}/analisis-de-carga.md`);
  log.ok('Valores sugeridos: config/experimento.sugerido.env (revísalos y copia a experimento.env los que adoptes)');
  log.info('Siguiente paso: make run-hpa y make run-keda');
}

/** @param {string} dir */
function printSummary(dir) {
  const kpis = computeKpis(loadRun(dir));
  const spike = kpis.reactions.find((reaction) => reaction.phase === 'rafaga');
  log.step('Resumen de la corrida');
  log.info(`Transacciones: ${whole(kpis.overall.tx)}  ·  buenas: ${kpis.overall.goodRatio === null ? '–' : percent(kpis.overall.goodRatio, 2)}  ·  malas: ${whole(kpis.overall.bad)}`);
  if (spike) {
    const o = spike.workloads.order;
    log.info(`Ráfaga → decide escalar: ${sec(o.decisionSeconds)} · primer pod listo: ${sec(o.firstReadySeconds)} · capacidad suficiente: ${sec(o.capacitySeconds)} · cliente recuperado: ${spike.recovered ? sec(spike.recoverSeconds) : 'no se recuperó'}`);
  }
  log.info(`order-service: máx ${kpis.efficiency.order.maxReplicas ?? '–'} réplicas, ${formatNumber(kpis.efficiency.order.replicaSeconds / 60, 1)} réplicas·min  ·  cola máx: ${kpis.queue.max === null ? '–' : whole(kpis.queue.max)}`);
  if (kpis.dataQuality.missing.length > 0) log.warn(`Faltan series: ${kpis.dataQuality.missing.join(', ')}`);
  if (kpis.dataQuality.droppedIterations > 0) log.warn(`k6 descartó ${whole(kpis.dataQuality.droppedIterations)} iteraciones (le faltaron VUs): la demanda real fue menor a la planeada.`);
}

/** @param {number | null} seconds */
function sec(seconds) {
  return seconds === null ? '–' : `${Math.round(seconds)} s`;
}
