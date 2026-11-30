// @ts-check
// Pruebas de la lógica del laboratorio. No necesitan clúster:  make test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildCalibrationProfile, buildPurchaseProfile, parseDuration, phaseAt, targetRateAt } from '../../loadtest/k6/perfil.js';
import { ROOT, parseEnv } from '../lib/env.mjs';
import { buildQueries } from '../lib/queries.mjs';
import { hpaMetrics, k6Env, renderK6Job, renderStrategy } from '../lib/strategies.mjs';
import { render } from '../lib/template.mjs';
import { renderCalibrationMarkdown, renderSuggestedEnv } from '../report/calibration-render.mjs';
import { analyzeCalibration } from '../report/calibration.mjs';
import { computeKpis, neededReplicas } from '../report/kpis.mjs';
import { comparisonRows, renderHtml, renderMarkdown, verdict, warningItems } from '../report/render.mjs';
import { directionChanges, firstTime, increase, integrate, linearFit, meanOver, secondsWhere, valueAt } from '../report/series.mjs';
import { formatInteger, niceScale, placeLabels } from '../report/svg.mjs';
import { CONFIG, syntheticCalibration, syntheticRun } from './synthetic.mjs';

const EXP = parseEnv(readFileSync(join(ROOT, 'config/experimento.env'), 'utf8'));
const LAB = parseEnv(readFileSync(join(ROOT, 'config/lab.env'), 'utf8'));

// ── Configuración ───────────────────────────────────────────────────────────

test('parseEnv ignora comentarios, también al final de la línea', () => {
  const env = parseEnv('# título\nA=1\nB = dos   # nota\nC="con # dentro"\nD=\n  \nURL=oci://x/y\n');
  assert.deepEqual(env, { A: '1', B: 'dos', C: 'con # dentro', D: '', URL: 'oci://x/y' });
});

test('experimento.env trae todas las variables que usan plantillas y perfil', () => {
  assert.doesNotThrow(() => buildPurchaseProfile(EXP));
  assert.doesNotThrow(() => buildCalibrationProfile(EXP));
  assert.doesNotThrow(() => renderStrategy('hpa', EXP));
  assert.doesNotThrow(() => renderStrategy('keda', EXP));
  for (const key of Object.keys(CONFIG)) assert.ok(key in EXP, `falta ${key} en config/experimento.env`);
});

test('ninguna variable del experimento usa el prefijo reservado de k6', () => {
  for (const key of Object.keys(EXP)) assert.ok(!key.startsWith('K6_'), `${key} chocaría con las opciones de k6`);
});

// ── Plantillas ──────────────────────────────────────────────────────────────

test('render sustituye ${VAR}, respeta $rc y $? y falla si falta un valor', () => {
  assert.equal(render('a=${A} rc=$rc st=$? ${B}', { A: '1', B: 0 }), 'a=1 rc=$rc st=$? 0');
  assert.throws(() => render('${NO_EXISTE}', {}), /NO_EXISTE/);
});

test('hpaMetrics arma cpu, memory o ambas, y rechaza lo demás', () => {
  const both = hpaMetrics('cpu+memory', 'order-service', 60, 70, 'X');
  assert.deepEqual(
    both.map((m) => [m.type, m.containerResource.name, m.containerResource.container, m.containerResource.target.averageUtilization]),
    [
      ['ContainerResource', 'cpu', 'order-service', 60],
      ['ContainerResource', 'memory', 'order-service', 70],
    ],
  );
  assert.equal(hpaMetrics('memory', 'c', 60, 70, 'X').length, 1);
  assert.throws(() => hpaMetrics('ram', 'c', 60, 70, 'HPA_ORDER_METRIC'), /HPA_ORDER_METRIC/);
  assert.throws(() => hpaMetrics('cpu+cpu', 'c', 60, 70, 'X'));
  assert.throws(() => hpaMetrics('', 'c', 60, 70, 'X'));
});

test('las dos estrategias comparten límites de réplicas y política de escalado', () => {
  const hpa = renderStrategy('hpa', EXP);
  const keda = renderStrategy('keda', EXP);
  assert.ok(!/\$\{[A-Z]/.test(hpa) && !/\$\{[A-Z]/.test(keda), 'quedaron variables sin sustituir');
  /** @param {string} text */
  const behaviors = (text) => [...text.matchAll(/stabilizationWindowSeconds: (\d+)/g)].map((m) => m[1]).join(',');
  assert.equal(behaviors(hpa), behaviors(keda));
  assert.equal(behaviors(hpa), `${EXP.SCALE_UP_STABILIZATION_SECONDS},${EXP.SCALE_DOWN_STABILIZATION_SECONDS},${EXP.SCALE_UP_STABILIZATION_SECONDS},${EXP.SCALE_DOWN_STABILIZATION_SECONDS}`);
  assert.match(hpa, new RegExp(`minReplicas: ${EXP.ORDER_MIN_REPLICAS}\\n  maxReplicas: ${EXP.ORDER_MAX_REPLICAS}`));
  assert.match(keda, new RegExp(`minReplicaCount: ${EXP.ORDER_MIN_REPLICAS}\\n  maxReplicaCount: ${EXP.ORDER_MAX_REPLICAS}`));
  assert.match(keda, new RegExp(`threshold: "${EXP.KEDA_ORDER_RPS_PER_POD}"`));
});

test('la consulta de KEDA es la misma que registra el laboratorio', () => {
  const keda = renderStrategy('keda', EXP);
  const recorded = buildQueries('x').order_arrivals.query;
  const expected = recorded.replace('[20s]', `[${EXP.KEDA_ORDER_RATE_WINDOW}]`);
  // La usan los dos ScaledObject: order-service y el ritmo de entrada de makeline-service
  assert.equal(keda.split(`query: ${expected}`).length - 1, 2, 'los disparadores y el catálogo miden cosas distintas');
  assert.match(keda, new RegExp(`threshold: "${EXP.KEDA_MAKELINE_RATE_PER_POD}"`));
  assert.match(keda, new RegExp(`value: "${EXP.KEDA_MAKELINE_QUEUE_PER_POD}"`));
});

test('respuestas y latencia de order-service no exigen el workload del otro extremo', () => {
  // Hubble no siempre etiqueta el workload del par (en AKS faltó en 2 de cada 3 POST):
  // exigir store-front hacía que las respuestas contaran un tercio de las llegadas.
  const q = buildQueries('x');
  for (const name of ['order_responses_by_status', 'order_server_p95']) {
    assert.doesNotMatch(q[name].query, /store-front/, `${name} vuelve a exigir el par`);
    assert.match(q[name].query, /source_workload="order-service",reporter="server"/);
    assert.match(q[name].query, /method="POST"/);
  }
});

test('pods y memoria por workload solo cuentan contenedores en ejecución (no las series viejas de cAdvisor)', () => {
  // Tras reiniciar la tienda, cAdvisor siguió publicando los pods muertos ~3,5 min:
  // contar sus series duplicaba los pods y partía por la mitad los valores por pod.
  const q = buildQueries('x');
  assert.match(q.pods_running.query, /^count by \(container\) \(kube_pod_container_status_running\{[^}]*\} == 1\)$/);
  assert.doesNotMatch(q.pods_running.query, /container_memory_working_set_bytes/);
  assert.match(q.memory_bytes.query, /container_memory_working_set_bytes\{[^}]*\} \* on \(namespace, pod, container\) group_left \(\) \(kube_pod_container_status_running\{[^}]*\} == 1\)/);
});

test('los acumulados de k6 no bajan cuando la serie de una fase deja de actualizarse', () => {
  // k6 escribe una serie por fase; al vencer la de una fase, sum() la perdía y el total bajaba.
  const q = buildQueries('x');
  for (const name of ['k6_tx_cum', 'k6_tx_ok_cum', 'k6_tx_good_cum', 'k6_tx_failed_cum', 'k6_dropped_cum', 'k6_tx_by_phase', 'k6_tx_ok_by_phase', 'k6_tx_good_by_phase', 'k6_tx_failed_by_phase']) {
    assert.match(q[name].query, /max_over_time\(k6_[a-z_]+_total\{run_id="x"\}\[1h\]\)/, `${name} vuelve a usar la serie instantánea`);
  }
});

test('las pérdidas del ring buffer de Hubble (consumidores) no cuentan como pérdida de métricas', () => {
  const q = buildQueries('x');
  assert.match(q.hubble_lost_events.query, /source!="hubble_ring_buffer"/);
  assert.match(q.hubble_ring_buffer_lost.query, /source="hubble_ring_buffer"/);
  assert.equal(q.hubble_ring_buffer_lost.optional, true);
});

test('calidad de datos: la señal de Hubble debe coincidir con lo que envió k6', () => {
  const ok = computeKpis(syntheticRun('keda'));
  assert.ok(ok.dataQuality.signalRatioMin !== null && Math.abs(ok.dataQuality.signalRatioMin - 1) < 0.03, `ratio ${ok.dataQuality.signalRatioMin}`);
  const off = syntheticRun('keda');
  off.series.order_arrivals = off.series.order_arrivals.map((m) => ({ ...m, values: m.values.map(([t, v]) => [t, String(Number(v) * 0.8)]) }));
  const bad = computeKpis(off);
  assert.ok(bad.dataQuality.signalRatioMin < 0.9);
  assert.ok(warningItems(computeKpis(syntheticRun('hpa')), bad).some((w) => w.blocking && /Hubble vio llegar/.test(w.text)));
});

test('las pérdidas de Hubble avisan pero no bloquean si la señal coincide con k6', () => {
  const hpa = computeKpis(syntheticRun('hpa'));
  const keda = computeKpis(syntheticRun('keda'));
  keda.dataQuality.hubbleLostEventsMax = 17.5;
  const items = warningItems(hpa, keda);
  assert.ok(items.some((w) => !w.blocking && /Hubble perdió/.test(w.text)));
  assert.ok(!items.some((w) => w.blocking));
});

test('k6 cabe en el nodo loadgen por defecto', async () => {
  // El Job pide 6 vCPU: con el loadgen de 4 vCPU que traía el repo, el pod quedaba Pending.
  const { k6CpuRequest } = await import('../cmd/preflight.mjs');
  assert.equal(k6CpuRequest(), 6);
  const tf = readFileSync(join(ROOT, 'infra/terraform/variables.tf'), 'utf8');
  const size = /variable "loadgen_vm_size"[\s\S]*?default\s*=\s*"([^"]+)"/.exec(tf)?.[1] ?? '';
  const vcpus = Number(/Standard_[A-Z]+(\d+)/.exec(size)?.[1]);
  assert.ok(vcpus >= 8, `loadgen por defecto ${size}: ${vcpus} vCPU`);
});

test('el Job de k6 recibe el experimento completo y el modo', () => {
  const job = renderK6Job({ runId: 'hpa-20261122-031500', strategy: 'hpa', image: LAB.K6_IMAGE, exp: EXP, mode: 'compras' });
  assert.match(job, /name: k6-hpa-20261122-031500/);
  assert.match(job, /--tag run_id=hpa-20261122-031500/);
  assert.ok(job.includes('rc=$?'), 'el script del contenedor debe quedar intacto');
  const env = k6Env(EXP, 'calibracion');
  assert.equal(env.find((e) => e.name === 'LAB_MODE')?.value, 'calibracion');
  assert.equal(env.find((e) => e.name === 'RPS_SPIKE')?.value, EXP.RPS_SPIKE);
});

// ── Perfil de carga ─────────────────────────────────────────────────────────

test('parseDuration entiende los formatos habituales', () => {
  assert.equal(parseDuration('45s'), 45);
  assert.equal(parseDuration('4m'), 240);
  assert.equal(parseDuration('1m30s'), 90);
  assert.equal(parseDuration('1h'), 3600);
  assert.equal(parseDuration('20'), 20);
  assert.throws(() => parseDuration('rápido'));
  assert.throws(() => parseDuration('4 minutos'));
});

test('el perfil de compras tiene 5 fases contiguas y la tasa correcta en cada una', () => {
  const profile = buildPurchaseProfile(CONFIG);
  assert.deepEqual(profile.phases.map((p) => p.name), ['base', 'rampa', 'meseta', 'rafaga', 'descenso']);
  assert.equal(profile.totalSeconds, 120 + 240 + 240 + 10 + 240 + 10 + 360);
  profile.phases.forEach((phase, i) => {
    if (i > 0) assert.equal(phase.start, profile.phases[i - 1].end);
  });
  assert.equal(targetRateAt(profile, 60), 40);
  assert.equal(targetRateAt(profile, 240), 140); // mitad de la rampa
  assert.equal(targetRateAt(profile, 500), 240);
  assert.equal(targetRateAt(profile, 605), 420); // mitad del salto de 10 s
  assert.equal(targetRateAt(profile, 700), 600);
  assert.equal(targetRateAt(profile, 1000), 40);
  assert.equal(phaseAt(profile.phases, 601), 'rafaga');
  assert.equal(phaseAt(profile.phases, 99999), 'descenso');
});

test('el perfil de calibración sube por escalones y vuelve al primero', () => {
  const profile = buildCalibrationProfile(CONFIG);
  const steps = profile.phases.filter((p) => p.name.startsWith('escalon-'));
  assert.equal(steps.length, 7);
  assert.equal(profile.phases.at(-1)?.name, 'retorno');
  assert.equal(profile.phases.at(-1)?.rps, 40);
  assert.equal(phaseAt(profile.phases, 47), 'transicion');
  assert.equal(targetRateAt(profile, steps[2].start + 10), 120);
});

// ── Series ──────────────────────────────────────────────────────────────────

test('operaciones básicas sobre series', () => {
  const p = [
    { t: 0, v: 2 },
    { t: 10, v: 2 },
    { t: 20, v: 6 },
    { t: 30, v: 6 },
    { t: 40, v: 3 },
  ];
  assert.equal(valueAt(p, 25), 6);
  assert.equal(valueAt(p, -1), null);
  assert.equal(integrate(p, 0, 40), 2 * 20 + 6 * 20);
  assert.equal(integrate(p, 5, 25), 2 * 15 + 6 * 5);
  assert.equal(meanOver(p, 0, 40), 4);
  assert.equal(increase([{ t: 5, v: 10 }, { t: 15, v: 40 }], 0, 20), 40);
  assert.equal(firstTime(p, 0, 40, (v) => v >= 6), 20);
  assert.equal(firstTime(p, 0, 40, (v) => v >= 6, 10), 20);
  assert.equal(firstTime(p, 0, 40, (v) => v >= 6, 30), null); // no se sostiene 30 s
  assert.equal(secondsWhere(p, 0, 40, (v) => v > 2), 20);
  assert.equal(directionChanges(p, 0, 40), 1);
  const fit = linearFit([{ x: 1, y: 3 }, { x: 2, y: 5 }, { x: 3, y: 7 }]);
  assert.ok(fit && Math.abs(fit.slope - 2) < 1e-9 && Math.abs(fit.intercept - 1) < 1e-9 && Math.abs(fit.r2 - 1) < 1e-9);
  assert.equal(linearFit([{ x: 1, y: 3 }]), null);
});

test('neededReplicas respeta mínimos y máximos', () => {
  assert.equal(neededReplicas(600, 60, 2, 15), 10);
  assert.equal(neededReplicas(10, 60, 2, 15), 2);
  assert.equal(neededReplicas(5000, 60, 2, 15), 15);
  assert.equal(neededReplicas(240, 60, 2, 15), 4);
});

test('niceScale da ejes redondos, y enteros cuando se pide', () => {
  assert.deepEqual(niceScale(100), { max: 100, ticks: [0, 25, 50, 75, 100] });
  assert.equal(niceScale(13).max, 15);
  assert.equal(niceScale(0).max, 1);
  assert.deepEqual(niceScale(10, true).ticks, [0, 5, 10]);
  assert.deepEqual(niceScale(3, true).ticks, [0, 1, 2, 3]);
  assert.ok(niceScale(15, true).ticks.every((tick) => Number.isInteger(tick)));
});

test('formatInteger agrupa miles con punto', () => {
  assert.equal(formatInteger(14915.4), '14.915');
  assert.equal(formatInteger(6215), '6.215');
  assert.equal(formatInteger(262000), '262.000');
  assert.equal(formatInteger(999), '999');
  assert.equal(formatInteger(0), '0');
});

test('las etiquetas de fin de línea no se pisan ni se salen del gráfico', () => {
  const top = placeLabels([{ name: 'a', yEnd: 30 }, { name: 'b', yEnd: 30 }], 36, 216);
  assert.deepEqual(top.map((l) => l.y), [36, 50]);
  const bottom = placeLabels([{ name: 'a', yEnd: 216 }, { name: 'b', yEnd: 216 }, { name: 'c', yEnd: 216 }], 36, 216);
  assert.deepEqual(bottom.map((l) => l.y), [188, 202, 216]);
  const apart = placeLabels([{ name: 'a', yEnd: 60 }, { name: 'b', yEnd: 150 }], 36, 216);
  assert.deepEqual(apart.map((l) => l.y), [60, 150]);
});

// ── Indicadores ─────────────────────────────────────────────────────────────

test('computeKpis mide reacción, eficiencia y cola sobre una corrida sintética', () => {
  const hpa = computeKpis(syntheticRun('hpa'));
  const keda = computeKpis(syntheticRun('keda'));

  // Las dos corridas reciben la misma demanda
  assert.equal(Math.round(hpa.overall.tx), Math.round(keda.overall.tx));
  assert.equal(hpa.phases.length, 5);
  assert.ok(hpa.phases.every((p) => p.tx > 0));
  assert.equal(Math.round(hpa.phases.reduce((sum, p) => sum + p.tx, 0)), Math.round(hpa.overall.tx));

  // Ambas terminan necesitando 10 pods en la ráfaga
  for (const k of [hpa, keda]) {
    const spike = k.reactions.find((r) => r.phase === 'rafaga');
    assert.ok(spike);
    assert.equal(spike.workloads.order.needed, 10);
    assert.ok(spike.workloads.order.decisionSeconds !== null && spike.workloads.order.capacitySeconds !== null);
    assert.ok(spike.workloads.order.decisionSeconds <= spike.workloads.order.firstReadySeconds);
    assert.ok(spike.workloads.order.firstReadySeconds <= spike.workloads.order.capacitySeconds);
  }
  // En el modelo sintético la señal de demanda llega antes: debe reflejarse
  const hSpike = hpa.reactions.find((r) => r.phase === 'rafaga');
  const kSpike = keda.reactions.find((r) => r.phase === 'rafaga');
  assert.ok(hSpike && kSpike);
  assert.ok(kSpike.workloads.order.capacitySeconds < hSpike.workloads.order.capacitySeconds);
  assert.ok(keda.overall.bad < hpa.overall.bad);
  assert.ok(hSpike.degraded && hSpike.recovered && (hSpike.recoverSeconds ?? 0) > 0);

  // Eficiencia: integral de réplicas y vuelta al mínimo
  assert.ok(hpa.efficiency.order.replicaSeconds > 0 && hpa.efficiency.order.idealReplicaSeconds > 0);
  assert.equal(hpa.efficiency.order.maxReplicas, 10);
  assert.ok(hpa.efficiency.order.scaleDownSeconds !== null);
  assert.equal(hpa.startup.order.count, 1); // solo el pod creado durante la prueba
  assert.equal(hpa.startup.order.medianSeconds, 12);
  assert.deepEqual(hpa.dataQuality.missing, []);
});

test('computeKpis no revienta si faltan series y lo declara', () => {
  const run = syntheticRun('hpa');
  const partial = { meta: run.meta, series: { k6_tx_cum: run.series.k6_tx_cum } };
  const k = computeKpis(/** @type {any} */ (partial));
  assert.ok(k.dataQuality.missing.includes('replicas_ready'));
  assert.equal(k.efficiency.order.maxReplicas, null);
  assert.equal(k.queue.max, null);
});

test('el informe se genera sin huecos (ni NaN ni undefined)', () => {
  const run = syntheticRun('hpa');
  const hpa = computeKpis(run);
  const keda = computeKpis(syntheticRun('keda'));
  const rows = comparisonRows(hpa, keda);
  assert.ok(rows.length > 20);
  assert.ok(rows.some((row) => verdict(row) === 'KEDA'));
  const md = renderMarkdown(hpa, keda);
  const html = renderHtml(hpa, keda, { phases: run.meta.profile.phases, totalSeconds: run.meta.profile.totalSeconds, generatedAt: 'prueba', config: run.meta.config });
  for (const text of [md, html]) {
    assert.ok(!/\bNaN\b/.test(text), 'hay NaN en el informe');
    assert.ok(!/undefined/.test(text), 'hay undefined en el informe');
  }
  assert.equal((html.match(/<figure class="chart"/g) ?? []).length, 7);
  assert.ok(html.includes('var(--series-1)') && html.includes('var(--series-2)'));
  assert.ok(!/<script[^>]*src=|<link[^>]*href=|https?:\/\//.test(html), 'el informe debe ser autocontenido');
});

test('verdict declara empate dentro de la tolerancia', () => {
  /** @type {any} */
  const base = { group: 'g', label: 'l', better: 'lower', format: String, tolerance: 5 };
  assert.equal(verdict({ ...base, hpa: 40, keda: 43 }), '≈');
  assert.equal(verdict({ ...base, hpa: 90, keda: 45 }), 'KEDA');
  assert.equal(verdict({ ...base, hpa: 45, keda: 90 }), 'HPA');
  // En porcentajes la tolerancia relativa se anula: 95 % vs 99,9 % no es empate
  assert.equal(verdict({ ...base, better: 'higher', hpa: 0.95, keda: 0.999, tolerance: 0.0005, relTolerance: 0 }), 'KEDA');
  assert.equal(verdict({ ...base, better: 'higher', hpa: 0.9990, keda: 0.9993, tolerance: 0.0005, relTolerance: 0 }), '≈');
  assert.equal(verdict({ ...base, hpa: null, keda: 3 }), '');
  assert.equal(verdict({ ...base, better: 'info', hpa: 1, keda: 9 }), '');
});

// ── Análisis de carga ───────────────────────────────────────────────────────

const MAKELINE = { cpuPerMsg: 0.0004, memBase: 30 * 1024 * 1024, capPerPod: 110 };

test('calibración: servicio limitado por CPU → recomienda cpu y estima el punto de operación', () => {
  // 1,6 m de CPU por orden/s; el pod (200m) se satura cerca de 120 órdenes/s
  const run = syntheticCalibration({ order: { cpuPerReq: 0.0016, memBase: 70 * 1024 * 1024, memPerReq: 20 * 1024, capPerPod: 120 }, makeline: MAKELINE });
  const a = analyzeCalibration(/** @type {any} */ (run));
  assert.equal(a.order.recommendation.metric, 'cpu');
  assert.ok(a.order.recommendation.confident);
  assert.ok(a.order.reachedSaturation);
  assert.ok(a.order.cpu.fit && Math.abs(a.order.cpu.fit.slope - 0.0016) < 1e-4);
  // 60 % de 200m = 120m → (0,120 − 0,004) / 0,0016 ≈ 72 órdenes/s por pod
  assert.ok(a.order.operatingRate !== null && Math.abs(a.order.operatingRate - 72.5) < 2, `punto de operación: ${a.order.operatingRate}`);
  assert.equal(a.suggestions.values.HPA_ORDER_METRIC, 'cpu');
  assert.equal(a.suggestions.values.KEDA_ORDER_RPS_PER_POD, '72');
  assert.equal(a.suggestions.values.RPS_SPIKE, String(10 * 72));
  assert.ok(a.suggestions.warnings.some((w) => /makeline-service/.test(w)), 'debe avisar que makeline no da abasto para la ráfaga');
  // makeline se satura con un solo pod: debe detectarlo por el crecimiento de la cola
  assert.ok(a.makeline.reachedSaturation);
  assert.ok(a.makeline.knee && a.makeline.knee.perPodRate !== null && a.makeline.knee.perPodRate <= 110);
});

test('calibración: memoria que sigue a la carga y se libera → recomienda memory', () => {
  // CPU casi plana; la memoria crece 0,55 Mi por orden/s y llega antes a su request (128 Mi)
  const run = syntheticCalibration({ order: { cpuPerReq: 0.0001, memBase: 40 * 1024 * 1024, memPerReq: 0.55 * 1024 * 1024, capPerPod: 130 }, makeline: MAKELINE });
  const a = analyzeCalibration(/** @type {any} */ (run));
  assert.equal(a.order.recommendation.metric, 'memory');
  assert.ok(a.order.memory.released !== null && a.order.memory.released > 0.9);
});

test('calibración: memoria que crece pero no se libera → no se recomienda', () => {
  const run = syntheticCalibration({ order: { cpuPerReq: 0.0016, memBase: 40 * 1024 * 1024, memPerReq: 0.55 * 1024 * 1024, sticky: true, capPerPod: 120 }, makeline: MAKELINE });
  const a = analyzeCalibration(/** @type {any} */ (run));
  assert.equal(a.order.recommendation.metric, 'cpu');
  assert.ok(a.order.memory.tracks && !a.order.memory.usable);
  assert.ok(a.order.recommendation.reasons.some((reason) => /no hay scale-down/.test(reason)));
});

test('calibración: ningún recurso sigue a la carga → cpu con reservas', () => {
  const run = syntheticCalibration({ order: { cpuPerReq: 0.00005, memBase: 70 * 1024 * 1024, memPerReq: 0, capPerPod: 1000 }, makeline: MAKELINE });
  const a = analyzeCalibration(/** @type {any} */ (run));
  assert.equal(a.order.recommendation.metric, 'cpu');
  assert.equal(a.order.recommendation.confident, false);
  assert.equal(a.order.reachedSaturation, false);
});

test('el informe de calibración y el archivo sugerido se generan completos', () => {
  const run = syntheticCalibration({ order: { cpuPerReq: 0.0016, memBase: 70 * 1024 * 1024, memPerReq: 20 * 1024, capPerPod: 120 }, makeline: MAKELINE });
  const a = analyzeCalibration(/** @type {any} */ (run));
  const md = renderCalibrationMarkdown(a);
  assert.ok(md.includes('## order-service') && md.includes('## makeline-service') && md.includes('Regla de decisión'));
  assert.ok(!/\bNaN\b|undefined/.test(md));
  const env = parseEnv(renderSuggestedEnv(a, 'prueba'));
  assert.equal(env.HPA_ORDER_METRIC, 'cpu');
  assert.ok(Number(env.KEDA_ORDER_RPS_PER_POD) > 0);
});
