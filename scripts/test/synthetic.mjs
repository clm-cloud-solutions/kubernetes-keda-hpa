// @ts-check
// Datos sintéticos para probar el análisis sin clúster.
//
// Simula, paso a paso, una tienda con un autoscaler sencillo y genera el mismo
// formato que exporta Prometheus. No pretende predecir el resultado real del
// experimento: solo ejercitar el código con series de forma realista.
import { buildCalibrationProfile, buildPurchaseProfile, phaseAt, targetRateAt } from '../../loadtest/k6/perfil.js';

export const CONFIG = {
  ORDER_MIN_REPLICAS: '2',
  ORDER_MAX_REPLICAS: '15',
  MAKELINE_MIN_REPLICAS: '1',
  MAKELINE_MAX_REPLICAS: '10',
  HPA_ORDER_METRIC: 'cpu',
  HPA_ORDER_CPU_TARGET: '60',
  HPA_ORDER_MEMORY_TARGET: '70',
  HPA_MAKELINE_METRIC: 'cpu',
  HPA_MAKELINE_CPU_TARGET: '60',
  HPA_MAKELINE_MEMORY_TARGET: '70',
  KEDA_ORDER_RPS_PER_POD: '60',
  KEDA_ORDER_RATE_WINDOW: '20s',
  KEDA_MAKELINE_RATE_PER_POD: '100',
  KEDA_MAKELINE_QUEUE_PER_POD: '500',
  SCALE_UP_STABILIZATION_SECONDS: '0',
  SCALE_UP_PERCENT: '100',
  SCALE_UP_PODS: '4',
  SCALE_UP_PERIOD_SECONDS: '15',
  SCALE_DOWN_STABILIZATION_SECONDS: '120',
  SCALE_DOWN_PERCENT: '50',
  SCALE_DOWN_PERIOD_SECONDS: '60',
  RPS_BASE: '40',
  RPS_PLATEAU: '240',
  RPS_SPIKE: '600',
  T_WARMUP: '2m',
  T_RAMP: '4m',
  T_PLATEAU: '4m',
  T_SPIKE_RISE: '10s',
  T_SPIKE: '4m',
  T_SPIKE_FALL: '10s',
  T_COOLDOWN: '6m',
  SLO_LATENCY_MS: '500',
  SLO_TARGET: '0.99',
  REQUEST_TIMEOUT: '5s',
  SETTLE_SECONDS: '90',
  EXPORT_STEP_SECONDS: '5',
  LOAD_PREALLOCATED_VUS: '400',
  LOAD_MAX_VUS: '3000',
  CAL_ORDER_REPLICAS: '2',
  CAL_MAKELINE_REPLICAS: '1',
  CAL_STEPS_RPS: '40,80,120,160,200,240,280',
  CAL_STEP_DURATION: '45s',
  CAL_RETURN_DURATION: '90s',
};

const T0 = 1_795_000_000; // epoch (s) arbitrario
const STEP = 5;

/** @param {Record<string, string>} labels @param {[number, number][]} points */
const matrix = (labels, points) => ({ metric: labels, values: points.map(([t, v]) => /** @type {[number, string]} */ ([t, String(v)])) });

/**
 * Corrida sintética del experimento.
 * @param {'hpa' | 'keda'} strategy
 * @param {Partial<typeof CONFIG>} [overrides]
 */
export function syntheticRun(strategy, overrides = {}) {
  const config = { ...CONFIG, ...overrides };
  const profile = buildPurchaseProfile(config);
  const perPod = Number(config.KEDA_ORDER_RPS_PER_POD); // punto de operación
  const cap = perPod / 0.6; // capacidad máxima por pod (100 % de CPU)
  const min = Number(config.ORDER_MIN_REPLICAS);
  const max = Number(config.ORDER_MAX_REPLICAS);
  const startup = 15; // s que tarda un pod nuevo en estar listo
  const signalLag = strategy === 'hpa' ? 30 : 10; // retraso de la señal

  let ready = min;
  let spec = min;
  /** @type {{ at: number, count: number }[]} */
  let pending = [];
  let queue = 0;
  let makeline = 1;
  let tx = 0;
  let ok = 0;
  let good = 0;
  let failed = 0;
  let lastScaleDown = -1e9;
  /** @type {Record<string, { tx: number, ok: number, good: number, failed: number, worst: number }>} */
  const byPhase = {};
  /** @type {Record<string, [number, number][]>} */
  const s = { txRate: [], goodRate: [], failedRate: [], txCum: [], okCum: [], goodCum: [], failedCum: [], ready: [], spec: [], mkReady: [], mkSpec: [], queue: [], cpu: [], mem: [], pods: [], arrivals: [], p95: [], mkCpu: [], mkMem: [], mkPods: [], throttled: [] };
  /** @type {Record<string, Record<string, [number, number][]>>} */
  const phaseSeries = { tx: {}, ok: {}, good: {}, failed: {}, p50: {}, p95: {}, p99: {} };

  for (let t = 0; t <= profile.totalSeconds; t += STEP) {
    const now = T0 + t;
    const offered = targetRateAt(profile, t);
    const seen = targetRateAt(profile, Math.max(0, t - signalLag));

    // Pods que terminan de arrancar
    for (const item of pending.filter((p) => p.at <= t)) ready += item.count;
    pending = pending.filter((p) => p.at > t);

    // Autoscaler cada 15 s
    if (t % 15 === 0) {
      let desired;
      if (strategy === 'hpa') {
        const util = Math.min(1, seen / (ready * cap)); // la CPU se satura en 100 %
        desired = Math.ceil((spec * util) / 0.6 - 1e-9);
      } else {
        desired = Math.ceil(seen / perPod - 1e-9);
      }
      desired = Math.min(max, Math.max(min, desired));
      if (desired > spec) {
        const allowed = Math.max(spec * 2, spec + 4); // behavior: 100 % o 4 pods
        const next = Math.min(desired, allowed);
        pending.push({ at: t + startup, count: next - spec });
        spec = next;
      } else if (desired < spec && t - lastScaleDown >= 60 && seen <= targetRateAt(profile, Math.max(0, t - 120)) + 1) {
        const next = Math.max(desired, Math.ceil(spec / 2));
        ready -= spec - next;
        spec = next;
        lastScaleDown = t;
      }
    }

    // Servicio
    const capacity = ready * cap;
    const overload = offered / capacity;
    const goodFraction = overload <= 0.95 ? 1 : overload <= 1 ? 0.97 : Math.max(0.3, 1 / overload - 0.15);
    const failFraction = overload > 1.3 ? 0.1 : 0;
    const n = offered * STEP;
    const name = phaseAt(profile.phases, t);
    byPhase[name] ??= { tx: 0, ok: 0, good: 0, failed: 0, worst: 0 };
    tx += n;
    ok += n * (1 - failFraction);
    good += n * goodFraction;
    failed += n * failFraction;
    byPhase[name].tx += n;
    byPhase[name].ok += n * (1 - failFraction);
    byPhase[name].good += n * goodFraction;
    byPhase[name].failed += n * failFraction;
    const latency = overload <= 0.6 ? 0.04 : overload <= 0.95 ? 0.04 + (overload - 0.6) * 0.3 : Math.min(5, 0.3 + (overload - 0.95) * 6);
    byPhase[name].worst = Math.max(byPhase[name].worst, latency);

    // Cola y makeline (un modelo igual de simple)
    const mkCap = makeline * (Number(config.KEDA_MAKELINE_RATE_PER_POD) / 0.6);
    const served = Math.min(offered, capacity) * (1 - failFraction);
    queue = Math.max(0, queue + (served - mkCap) * STEP);
    if (t % 15 === 0) {
      const want = strategy === 'keda' ? Math.max(Math.ceil(served / Number(config.KEDA_MAKELINE_RATE_PER_POD)), Math.ceil(queue / Number(config.KEDA_MAKELINE_QUEUE_PER_POD))) : Math.ceil((makeline * Math.min(1, served / mkCap)) / 0.6 - 1e-9);
      makeline = Math.min(Number(config.MAKELINE_MAX_REPLICAS), Math.max(Number(config.MAKELINE_MIN_REPLICAS), Math.min(want, makeline * 2)));
    }

    s.txRate.push([now, offered]);
    s.goodRate.push([now, offered * goodFraction]);
    s.failedRate.push([now, offered * failFraction]);
    s.txCum.push([now, tx]);
    s.okCum.push([now, ok]);
    s.goodCum.push([now, good]);
    s.failedCum.push([now, failed]);
    s.ready.push([now, ready]);
    s.spec.push([now, spec]);
    s.mkReady.push([now, makeline]);
    s.mkSpec.push([now, makeline]);
    s.queue.push([now, Math.round(queue)]);
    s.cpu.push([now, Math.min(offered, capacity) * (0.2 / cap)]); // núcleos totales
    s.mem.push([now, ready * 70 * 1024 * 1024]);
    s.pods.push([now, ready]);
    s.mkCpu.push([now, Math.min(served, mkCap) * (0.05 / (mkCap / makeline))]);
    s.mkMem.push([now, makeline * 30 * 1024 * 1024]);
    s.mkPods.push([now, makeline]);
    s.arrivals.push([now, offered]);
    s.p95.push([now, latency]);
    s.throttled.push([now, Math.min(1, Math.max(0, overload - 0.5))]);
    for (const [key, value] of /** @type {[string, number][]} */ ([['tx', byPhase[name].tx], ['ok', byPhase[name].ok], ['good', byPhase[name].good], ['failed', byPhase[name].failed], ['p50', 0.04], ['p95', byPhase[name].worst], ['p99', byPhase[name].worst * 1.4]])) {
      (phaseSeries[key][name] ??= []).push([now, value]);
    }
  }

  /** @param {Record<string, [number, number][]>} group */
  const perPhase = (group) => Object.entries(group).map(([phase, points]) => matrix({ phase }, points));
  const flat = (/** @type {[number, number][]} */ points, labels = {}) => [matrix(labels, points)];
  const constant = (/** @type {number} */ value) => s.ready.map(([t]) => /** @type {[number, number]} */ ([t, value]));

  const series = {
    order_arrivals: flat(s.arrivals),
    order_responses_by_status: flat(s.arrivals, { status: '201' }),
    order_server_p95: flat(s.p95),
    front_arrivals: flat(s.arrivals.map(([t, v]) => /** @type {[number, number]} */ ([t, v * 2]))),
    front_server_p95: flat(s.p95),
    hubble_lost_events: flat(constant(0)),
    replicas_ready: [matrix({ deployment: 'order-service' }, s.ready), matrix({ deployment: 'makeline-service' }, s.mkReady)],
    replicas_spec: [matrix({ deployment: 'order-service' }, s.spec), matrix({ deployment: 'makeline-service' }, s.mkSpec)],
    hpa_desired: [matrix({ horizontalpodautoscaler: 'order-service' }, s.spec)],
    pod_created: [matrix({ pod: 'order-service-abc' }, constant(T0 + 500)), matrix({ pod: 'order-service-old' }, constant(T0 - 900))],
    pod_ready_time: [matrix({ pod: 'order-service-abc' }, constant(T0 + 512)), matrix({ pod: 'order-service-old' }, constant(T0 - 880))],
    cpu_cores: [matrix({ container: 'order-service' }, s.cpu), matrix({ container: 'makeline-service' }, s.mkCpu)],
    memory_bytes: [matrix({ container: 'order-service' }, s.mem), matrix({ container: 'makeline-service' }, s.mkMem)],
    pods_running: [matrix({ container: 'order-service' }, s.pods), matrix({ container: 'makeline-service' }, s.mkPods)],
    cpu_throttled_ratio: [matrix({ container: 'order-service' }, s.throttled)],
    cpu_request_cores: [matrix({ container: 'order-service' }, constant(0.2)), matrix({ container: 'makeline-service' }, constant(0.05))],
    cpu_limit_cores: [matrix({ container: 'order-service' }, constant(0.2)), matrix({ container: 'makeline-service' }, constant(0.05))],
    memory_request_bytes: [matrix({ container: 'order-service' }, constant(128 * 1024 * 1024)), matrix({ container: 'makeline-service' }, constant(64 * 1024 * 1024))],
    memory_limit_bytes: [matrix({ container: 'order-service' }, constant(256 * 1024 * 1024)), matrix({ container: 'makeline-service' }, constant(128 * 1024 * 1024))],
    queue_ready: flat(s.queue),
    queue_unacked: flat(constant(0)),
    k6_tx_rate: flat(s.txRate),
    k6_tx_good_rate: flat(s.goodRate),
    k6_tx_failed_rate: flat(s.failedRate),
    k6_tx_cum: flat(s.txCum),
    k6_tx_ok_cum: flat(s.okCum),
    k6_tx_good_cum: flat(s.goodCum),
    k6_tx_failed_cum: flat(s.failedCum),
    k6_tx_by_phase: perPhase(phaseSeries.tx),
    k6_tx_ok_by_phase: perPhase(phaseSeries.ok),
    k6_tx_good_by_phase: perPhase(phaseSeries.good),
    k6_tx_failed_by_phase: perPhase(phaseSeries.failed),
    k6_tx_p50_by_phase: perPhase(phaseSeries.p50),
    k6_tx_p95_by_phase: perPhase(phaseSeries.p95),
    k6_tx_p99_by_phase: perPhase(phaseSeries.p99),
    k6_dropped_cum: flat(constant(0)),
    k6_vus: flat(constant(50)),
    keda_metric_value: [],
    keda_scaler_errors: [],
  };

  const meta = { runId: `${strategy}-sintetica`, strategy, mode: 'compras', t0Ms: T0 * 1000, tEndMs: (T0 + profile.totalSeconds) * 1000, config, profile };
  return { meta, series };
}

/**
 * Corrida sintética de calibración.
 * @param {{ order: { cpuPerReq: number, memBase: number, memPerReq: number, sticky?: boolean, capPerPod: number }, makeline: { cpuPerMsg: number, memBase: number, capPerPod: number } }} model
 */
export function syntheticCalibration(model) {
  const config = { ...CONFIG };
  const profile = buildCalibrationProfile(config);
  const orderPods = Number(config.CAL_ORDER_REPLICAS);
  const makelinePods = Number(config.CAL_MAKELINE_REPLICAS);
  /** @type {Record<string, [number, number][]>} */
  const s = { arrivals: [], cpu: [], mem: [], pods: [], mkCpu: [], mkMem: [], mkPods: [], queue: [], other: [] };
  /** @type {Record<string, Record<string, [number, number][]>>} */
  const phaseSeries = { tx: {}, good: {}, p95: {} };
  /** @type {Record<string, { tx: number, good: number }>} */
  const totals = {};
  let queue = 0;
  let peakMem = 0;

  for (let t = 0; t <= profile.totalSeconds; t += STEP) {
    const now = T0 + t;
    const offered = targetRateAt(profile, t);
    const perPod = offered / orderPods;
    const overloaded = perPod > model.order.capPerPod;
    const served = Math.min(offered, model.order.capPerPod * orderPods);
    let mem = model.order.memBase + model.order.memPerReq * perPod;
    peakMem = Math.max(peakMem, mem);
    if (model.order.sticky) mem = peakMem; // memoria que no se libera
    const consumed = Math.min(served, model.makeline.capPerPod * makelinePods);
    queue = Math.max(0, queue + (served - consumed) * STEP);

    s.arrivals.push([now, offered]);
    s.cpu.push([now, Math.min(perPod, model.order.capPerPod) * model.order.cpuPerReq * orderPods + 0.004 * orderPods]);
    s.mem.push([now, mem * orderPods]);
    s.pods.push([now, orderPods]);
    s.mkCpu.push([now, consumed * model.makeline.cpuPerMsg + 0.002 * makelinePods]);
    s.mkMem.push([now, model.makeline.memBase * makelinePods]);
    s.mkPods.push([now, makelinePods]);
    s.queue.push([now, Math.round(queue)]);
    s.other.push([now, 0.1]);

    const name = phaseAt(profile.phases, t);
    totals[name] ??= { tx: 0, good: 0 };
    totals[name].tx += offered * STEP;
    totals[name].good += offered * STEP * (overloaded ? 0.7 : 1);
    (phaseSeries.tx[name] ??= []).push([now, totals[name].tx]);
    (phaseSeries.good[name] ??= []).push([now, totals[name].good]);
    (phaseSeries.p95[name] ??= []).push([now, overloaded ? 2.5 : 0.05 + perPod / 2000]);
  }

  /** @param {Record<string, [number, number][]>} group */
  const perPhase = (group) => Object.entries(group).map(([phase, points]) => matrix({ phase }, points));
  const constant = (/** @type {number} */ value) => s.pods.map(([t]) => /** @type {[number, number]} */ ([t, value]));
  const others = ['store-front', 'product-service', 'rabbitmq', 'mongodb'];
  const series = {
    order_arrivals: [matrix({}, s.arrivals)],
    cpu_cores: [matrix({ container: 'order-service' }, s.cpu), matrix({ container: 'makeline-service' }, s.mkCpu), ...others.map((container) => matrix({ container }, s.other))],
    memory_bytes: [matrix({ container: 'order-service' }, s.mem), matrix({ container: 'makeline-service' }, s.mkMem), ...others.map((container) => matrix({ container }, constant(200 * 1024 * 1024)))],
    pods_running: [matrix({ container: 'order-service' }, s.pods), matrix({ container: 'makeline-service' }, s.mkPods), ...others.map((container) => matrix({ container }, constant(1)))],
    cpu_request_cores: [matrix({ container: 'order-service' }, constant(0.2)), matrix({ container: 'makeline-service' }, constant(0.05))],
    cpu_limit_cores: [matrix({ container: 'order-service' }, constant(0.2)), matrix({ container: 'makeline-service' }, constant(0.05)), ...others.map((container) => matrix({ container }, constant(1)))],
    memory_request_bytes: [matrix({ container: 'order-service' }, constant(128 * 1024 * 1024)), matrix({ container: 'makeline-service' }, constant(64 * 1024 * 1024))],
    memory_limit_bytes: [matrix({ container: 'order-service' }, constant(256 * 1024 * 1024)), matrix({ container: 'makeline-service' }, constant(128 * 1024 * 1024)), ...others.map((container) => matrix({ container }, constant(1024 * 1024 * 1024)))],
    queue_ready: [matrix({}, s.queue)],
    k6_tx_by_phase: perPhase(phaseSeries.tx),
    k6_tx_good_by_phase: perPhase(phaseSeries.good),
    k6_tx_p95_by_phase: perPhase(phaseSeries.p95),
  };
  const meta = { runId: 'cal-sintetica', strategy: 'ninguna', mode: 'calibracion', t0Ms: T0 * 1000, tEndMs: (T0 + profile.totalSeconds) * 1000, config, profile };
  return { meta, series };
}
