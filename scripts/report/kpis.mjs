// @ts-check
// Indicadores de una corrida (HPA o KEDA) a partir de sus series exportadas.
// Funciones puras: reciben meta + series y devuelven números.
import { targetRateAt } from '../../loadtest/k6/perfil.js';
import { byLabel, combine, directionChanges, firstTime, integrate, lastValue, maxIn, meanOver, pick, secondsWhere, valueAt, within } from './series.mjs';

/**
 * @typedef {import('./series.mjs').Point} Point
 * @typedef {import('./series.mjs').SeriesBundle} SeriesBundle
 * @typedef {{ name: string, label: string, start: number, end: number, rps: number, kind: string }} Phase
 * @typedef {object} RunMeta
 * @property {string} runId
 * @property {string} strategy
 * @property {string} mode
 * @property {number} t0Ms
 * @property {number} tEndMs
 * @property {Record<string, string>} config
 * @property {{ startRate: number, stages: { target: number, duration: string }[], phases: Phase[], totalSeconds: number }} profile
 * @typedef {{ meta: RunMeta, series: SeriesBundle }} Run
 */

const WORKLOADS = /** @type {const} */ ([
  { key: 'order', deployment: 'order-service', min: 'ORDER_MIN_REPLICAS', max: 'ORDER_MAX_REPLICAS', perPod: 'KEDA_ORDER_RPS_PER_POD' },
  { key: 'makeline', deployment: 'makeline-service', min: 'MAKELINE_MIN_REPLICAS', max: 'MAKELINE_MAX_REPLICAS', perPod: 'KEDA_MAKELINE_RATE_PER_POD' },
]);

/**
 * Réplicas "ideales" para una demanda: las que hacen falta para que cada pod
 * trabaje en su punto de operación (capacidad por pod de la configuración).
 * Es la vara común contra la que se mide a las dos estrategias.
 * @param {number} rate
 * @param {number} perPod
 * @param {number} min
 * @param {number} max
 */
export function neededReplicas(rate, perPod, min, max) {
  if (!(perPod > 0)) return min;
  return Math.min(max, Math.max(min, Math.ceil(rate / perPod - 1e-9)));
}

/**
 * @param {Run} run
 */
export function computeKpis(run) {
  const { meta, series } = run;
  const cfg = meta.config;
  const t0 = meta.t0Ms / 1000;
  const tEnd = t0 + meta.profile.totalSeconds;
  const sloTarget = Number(cfg.SLO_TARGET ?? 0.99);
  const step = Number(cfg.EXPORT_STEP_SECONDS ?? 5);

  // ── Lado cliente (k6) ─────────────────────────────────────────────────────
  const txCum = pick(series, 'k6_tx_cum');
  const okCum = pick(series, 'k6_tx_ok_cum');
  const goodCum = pick(series, 'k6_tx_good_cum');
  const failedCum = pick(series, 'k6_tx_failed_cum');
  const txRate = pick(series, 'k6_tx_rate');
  const goodRate = pick(series, 'k6_tx_good_rate');
  // Fracción de transacciones buenas en cada instante (ventana móvil de 20 s).
  const goodRatio = combine(txRate, goodRate, (all, good) => (all > 0 ? Math.min(1, good / all) : NaN));

  const txByPhase = byLabel(series, 'k6_tx_by_phase', 'phase');
  const okByPhase = byLabel(series, 'k6_tx_ok_by_phase', 'phase');
  const goodByPhase = byLabel(series, 'k6_tx_good_by_phase', 'phase');
  const failedByPhase = byLabel(series, 'k6_tx_failed_by_phase', 'phase');
  const p50ByPhase = byLabel(series, 'k6_tx_p50_by_phase', 'phase');
  const p95ByPhase = byLabel(series, 'k6_tx_p95_by_phase', 'phase');
  const p99ByPhase = byLabel(series, 'k6_tx_p99_by_phase', 'phase');

  const totalTx = lastValue(txCum) ?? 0;
  const totalGood = lastValue(goodCum) ?? 0;
  const totalOk = lastValue(okCum) ?? 0;
  const totalFailed = lastValue(failedCum) ?? 0;

  // ── Réplicas, recursos y cola ─────────────────────────────────────────────
  const queue = pick(series, 'queue_ready');
  const cpu = byLabel(series, 'cpu_cores', 'container');
  const mem = byLabel(series, 'memory_bytes', 'container');
  const pods = byLabel(series, 'pods_running', 'container');
  const throttled = byLabel(series, 'cpu_throttled_ratio', 'container');
  const cpuRequest = byLabel(series, 'cpu_request_cores', 'container');
  const memRequest = byLabel(series, 'memory_request_bytes', 'container');

  /** @param {string} deployment */
  const workloadSeries = (deployment) => {
    const cpuReq = lastValue(cpuRequest[deployment] ?? []) ?? NaN;
    const memReq = lastValue(memRequest[deployment] ?? []) ?? NaN;
    const running = pods[deployment] ?? [];
    return {
      ready: pick(series, 'replicas_ready', { deployment }),
      spec: pick(series, 'replicas_spec', { deployment }),
      cpuUtil: combine(cpu[deployment] ?? [], running, (cores, n) => (n > 0 && cpuReq > 0 ? cores / (n * cpuReq) : NaN)),
      memUtil: combine(mem[deployment] ?? [], running, (bytes, n) => (n > 0 && memReq > 0 ? bytes / (n * memReq) : NaN)),
      throttled: throttled[deployment] ?? [],
    };
  };

  /** @type {Record<string, ReturnType<typeof workloadSeries>>} */
  const ws = {};
  for (const w of WORKLOADS) ws[w.key] = workloadSeries(w.deployment);

  /** @param {(typeof WORKLOADS)[number]} w @param {number} rate */
  const needFor = (w, rate) => neededReplicas(rate, Number(cfg[w.perPod]), Number(cfg[w.min]), Number(cfg[w.max]));

  /**
   * Serie de réplicas ideales a lo largo de la prueba.
   * @param {(typeof WORKLOADS)[number]} w
   * @returns {Point[]}
   */
  const neededSeries = (w) => {
    /** @type {Point[]} */
    const out = [];
    for (let t = 0; t <= meta.profile.totalSeconds; t += step) {
      out.push({ t: t0 + t, v: needFor(w, targetRateAt(meta.profile, t)) });
    }
    return out;
  };

  // ── Por fase ──────────────────────────────────────────────────────────────
  const phases = meta.profile.phases.map((phase) => {
    const from = t0 + phase.start;
    const to = t0 + phase.end;
    const tx = lastValue(txByPhase[phase.name] ?? []) ?? 0;
    const good = lastValue(goodByPhase[phase.name] ?? []) ?? 0;
    const ok = lastValue(okByPhase[phase.name] ?? []) ?? 0;
    const failed = lastValue(failedByPhase[phase.name] ?? []) ?? 0;
    /** @type {Record<string, any>} */
    const workloads = {};
    for (const w of WORKLOADS) {
      const s = ws[w.key];
      workloads[w.key] = {
        readyMean: meanOver(s.ready, from, to),
        readyMax: maxIn(s.ready, from, to)?.v ?? null,
        readyEnd: valueAt(s.ready, to),
        needed: needFor(w, phase.rps),
        replicaSeconds: integrate(s.ready, from, to),
        cpuUtilMean: meanOver(s.cpuUtil, from, to),
        memUtilMean: meanOver(s.memUtil, from, to),
        throttledMean: meanOver(s.throttled, from, to),
      };
    }
    return {
      name: phase.name,
      label: phase.label,
      start: phase.start,
      end: phase.end,
      rps: phase.rps,
      tx,
      ok,
      good,
      failed,
      bad: Math.max(0, tx - good),
      // Las malas se reparten en lentas (2xx fuera del SLO de latencia) y con error
      // (HTTP no 2xx, red o timeout): no es lo mismo una respuesta tardía que ninguna.
      slow: Math.max(0, ok - good),
      goodRatio: tx > 0 ? good / tx : null,
      slowRatio: tx > 0 ? Math.max(0, ok - good) / tx : null,
      errorRatio: tx > 0 ? failed / tx : null,
      p50Ms: toMs(lastValue(p50ByPhase[phase.name] ?? [])),
      p95Ms: toMs(lastValue(p95ByPhase[phase.name] ?? [])),
      p99Ms: toMs(lastValue(p99ByPhase[phase.name] ?? [])),
      degradedSeconds: secondsWhere(goodRatio, from, to, (v) => v < sloTarget),
      queueMax: maxIn(queue, from, to)?.v ?? null,
      queueMean: meanOver(queue, from, to),
      workloads,
    };
  });

  // ── Reacción ante cada cambio de demanda (rampa y ráfaga) ───────────────────
  const reactions = meta.profile.phases
    .filter((phase) => phase.name === 'rampa' || phase.name === 'rafaga')
    .map((phase) => {
      const from = t0 + phase.start;
      const to = t0 + phase.end;
      /** @type {Record<string, any>} */
      const workloads = {};
      for (const w of WORKLOADS) {
        const s = ws[w.key];
        const specAtStart = valueAt(s.spec, from);
        const readyAtStart = valueAt(s.ready, from);
        const needed = needFor(w, phase.rps);
        const decision = specAtStart === null ? null : firstTime(s.spec, from, to, (v) => v > specAtStart);
        const firstReady = readyAtStart === null ? null : firstTime(s.ready, from, to, (v) => v > readyAtStart);
        const capacity = firstTime(s.ready, from, to, (v) => v >= needed, 10);
        workloads[w.key] = {
          replicasAtStart: readyAtStart,
          needed,
          alreadyEnough: readyAtStart !== null && readyAtStart >= needed,
          decisionSeconds: rel(decision, from),
          firstReadySeconds: rel(firstReady, from),
          capacitySeconds: rel(capacity, from),
          maxReady: maxIn(s.ready, from, to)?.v ?? null,
        };
      }
      // Recuperación vista por el cliente: desde que la fracción de buenas cae
      // bajo el objetivo hasta que vuelve y se mantiene 30 s.
      const dipped = firstTime(goodRatio, from, to, (v) => v < sloTarget);
      const recovered = dipped === null ? null : firstTime(goodRatio, dipped, to, (v) => v >= sloTarget, 30);
      const phaseKpi = phases.find((p) => p.name === phase.name);
      return {
        phase: phase.name,
        label: phase.label,
        degraded: dipped !== null,
        dipSeconds: rel(dipped, from),
        recoverSeconds: dipped === null ? 0 : rel(recovered, from),
        recovered: dipped === null || recovered !== null,
        degradedSeconds: phaseKpi?.degradedSeconds ?? 0,
        badTx: phaseKpi?.bad ?? 0,
        worstGoodRatio: minIn(goodRatio, from, to),
        workloads,
      };
    });

  // ── Eficiencia y estabilidad en toda la prueba ────────────────────────────
  const descent = meta.profile.phases.find((phase) => phase.name === 'descenso');
  /** @type {Record<string, any>} */
  const efficiency = {};
  for (const w of WORKLOADS) {
    const s = ws[w.key];
    const needed = neededSeries(w);
    const actual = integrate(s.ready, t0, tEnd);
    const ideal = integrate(needed, t0, tEnd);
    const shortfall = combine(s.ready, needed, (have, need) => Math.max(0, need - have));
    const surplus = combine(s.ready, needed, (have, need) => Math.max(0, have - need));
    const min = Number(cfg[w.min]);
    let scaleDown = null;
    if (descent) {
      const from = t0 + descent.start;
      const done = firstTime(s.spec, from, tEnd + 60, (v) => v <= min, 0);
      scaleDown = rel(done, from);
    }
    efficiency[w.key] = {
      replicaSeconds: actual,
      idealReplicaSeconds: ideal,
      overPct: ideal > 0 ? (actual - ideal) / ideal : null,
      underSeconds: secondsWhere(shortfall, t0, tEnd, (v) => v > 0),
      missingReplicaSeconds: integrate(shortfall, t0, tEnd),
      surplusReplicaSeconds: integrate(surplus, t0, tEnd),
      maxReplicas: maxIn(s.ready, t0, tEnd)?.v ?? null,
      flaps: directionChanges(s.spec, t0, tEnd),
      scaleDownSeconds: scaleDown,
      cpuUtilMean: meanOver(s.cpuUtil, t0, tEnd),
      memUtilMean: meanOver(s.memUtil, t0, tEnd),
      throttledMean: meanOver(s.throttled, t0, tEnd),
    };
  }

  // ── Cola (tramo asíncrono) ────────────────────────────────────────────────
  const queueMax = maxIn(queue, t0, tEnd + 60);
  let drainSeconds = null;
  if (descent) {
    const from = t0 + descent.start;
    const drained = firstTime(queue, from, tEnd + 60, (v) => v <= 50, 15);
    drainSeconds = rel(drained, from);
  }

  // ── Arranque de pods ──────────────────────────────────────────────────────
  const startup = podStartup(series, t0, tEnd);

  // ── Calidad de los datos ──────────────────────────────────────────────────
  const dropped = lastValue(pick(series, 'k6_dropped_cum')) ?? 0;
  const lost = maxIn(pick(series, 'hubble_lost_events'), t0, tEnd)?.v ?? 0;
  // La señal de KEDA es lo que Hubble ve llegar a order-service. En las fases
  // estables tiene que coincidir con lo que envió k6; si no, la señal miente.
  const arrivalsSeries = pick(series, 'order_arrivals');
  const agreement = meta.profile.phases
    .filter((phase) => phase.kind === 'steady' && phase.rps > 0)
    .map((phase) => {
      const from = t0 + phase.start + 30;
      const to = t0 + phase.end - 10;
      const sent = meanOver(txRate, from, to);
      const seen = meanOver(arrivalsSeries, from, to);
      return sent && seen !== null ? seen / sent : null;
    })
    .filter((v) => v !== null);
  const signalRatio = agreement.length ? Math.min(...agreement.map((v) => /** @type {number} */ (v))) : null;
  const signalRatioMax = agreement.length ? Math.max(...agreement.map((v) => /** @type {number} */ (v))) : null;
  const required = ['k6_tx_cum', 'k6_tx_good_cum', 'replicas_ready', 'replicas_spec', 'queue_ready', 'order_arrivals', 'cpu_cores'];
  const missing = required.filter((name) => (series[name] ?? []).length === 0);

  return {
    runId: meta.runId,
    strategy: meta.strategy,
    config: cfg,
    t0,
    tEnd,
    overall: {
      tx: totalTx,
      ok: totalOk,
      good: totalGood,
      failed: totalFailed,
      bad: Math.max(0, totalTx - totalGood),
      slow: Math.max(0, totalOk - totalGood),
      slowRatio: totalTx > 0 ? Math.max(0, totalOk - totalGood) / totalTx : null,
      goodRatio: totalTx > 0 ? totalGood / totalTx : null,
      errorRatio: totalTx > 0 ? totalFailed / totalTx : null,
      degradedSeconds: secondsWhere(goodRatio, t0, tEnd, (v) => v < sloTarget),
      sloTarget,
      sloLatencyMs: Number(cfg.SLO_LATENCY_MS ?? 500),
    },
    phases,
    reactions,
    efficiency,
    queue: {
      max: queueMax?.v ?? null,
      maxAtSeconds: queueMax ? queueMax.t - t0 : null,
      backlogSeconds: integrate(queue, t0, tEnd),
      drainSeconds,
    },
    startup,
    dataQuality: { droppedIterations: dropped, hubbleLostEventsMax: lost, missing, signalRatioMin: signalRatio, signalRatioMax },
    // Series ya alineadas a t0, para los gráficos.
    chart: {
      offered: relSeries(txRate, t0),
      goodRatio: relSeries(goodRatio, t0),
      orderReady: relSeries(ws.order.ready, t0),
      makelineReady: relSeries(ws.makeline.ready, t0),
      orderNeeded: relSeries(neededSeries(WORKLOADS[0]), t0),
      queue: relSeries(queue, t0),
      serverP95Ms: relSeries(pick(series, 'order_server_p95'), t0).map((p) => ({ t: p.t, v: p.v * 1000 })),
      orderCpuUtil: relSeries(ws.order.cpuUtil, t0).map((p) => ({ t: p.t, v: p.v * 100 })),
      arrivals: relSeries(pick(series, 'order_arrivals'), t0),
    },
  };
}

/**
 * Tiempo de arranque de los pods creados durante la prueba: de creado a Ready.
 * @param {SeriesBundle} series
 * @param {number} t0
 * @param {number} tEnd
 */
function podStartup(series, t0, tEnd) {
  const created = byLabel(series, 'pod_created', 'pod');
  const ready = byLabel(series, 'pod_ready_time', 'pod');
  /** @type {Record<string, number[]>} */
  const perWorkload = { order: [], makeline: [] };
  for (const [pod, points] of Object.entries(created)) {
    const createdAt = lastValue(points);
    const readyAt = lastValue(ready[pod] ?? []);
    if (createdAt === null || readyAt === null) continue;
    if (createdAt < t0 || createdAt > tEnd) continue; // solo los que nacieron escalando
    const seconds = readyAt - createdAt;
    if (!(seconds >= 0)) continue;
    if (pod.startsWith('order-service')) perWorkload.order.push(seconds);
    else if (pod.startsWith('makeline-service')) perWorkload.makeline.push(seconds);
  }
  /** @param {number[]} values */
  const stats = (values) => {
    if (values.length === 0) return { count: 0, medianSeconds: null, maxSeconds: null };
    const sorted = [...values].sort((a, b) => a - b);
    return { count: sorted.length, medianSeconds: sorted[Math.floor((sorted.length - 1) / 2)], maxSeconds: sorted[sorted.length - 1] };
  };
  return { order: stats(perWorkload.order), makeline: stats(perWorkload.makeline) };
}

/** @param {number | null} seconds */
function toMs(seconds) {
  return seconds === null ? null : seconds * 1000;
}

/** @param {number | null} t @param {number} from */
function rel(t, from) {
  return t === null ? null : Math.max(0, t - from);
}

/** @param {Point[]} points @param {number} from @param {number} to */
function minIn(points, from, to) {
  const inside = within(points, from, to);
  if (inside.length === 0) return null;
  return inside.reduce((min, point) => Math.min(min, point.v), Infinity);
}

/** @param {Point[]} points @param {number} t0 */
function relSeries(points, t0) {
  return points.map((point) => ({ t: point.t - t0, v: point.v }));
}
