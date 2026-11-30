// @ts-check
// Análisis de carga de los microservicios (make calibrate).
//
// Responde, con datos de una escalera de carga a réplicas fijas:
//   1. ¿Qué recurso sigue de verdad a la carga en cada servicio: CPU, memoria,
//      ambos o ninguno?  → qué métrica darle al HPA
//   2. ¿Cuántas transacciones por segundo atiende un pod en el punto de
//      operación elegido? → umbral de KEDA y tamaño del perfil de carga
//
// Funciones puras; las pruebas están en scripts/test/.
import { byLabel, combine, lastValue, linearFit, meanOver, pick, valueAt } from './series.mjs';

/**
 * @typedef {import('./series.mjs').Point} Point
 * @typedef {import('./kpis.mjs').Run} Run
 */

// Umbrales de la regla de decisión. Están aquí, a la vista, para discutirlos.
export const RULES = {
  minR2: 0.8, //            el recurso debe explicar ≥ 80 % de su variación con la carga
  minSpanPoints: 20, //     y moverse ≥ 20 puntos de utilización (sobre el request) entre el primer y el último escalón sano
  minReleased: 0.5, //      la memoria debe devolver ≥ 50 % de lo que creció cuando la carga baja
  closeCallPoints: 15, //   si CPU y memoria quedan a < 15 puntos en el codo, se sugieren las dos
  queueGrowthRatio: 0.03, // un consumidor se considera saturado si la cola crece > 3 % del ritmo de publicación
};

/**
 * @param {Run} run
 */
export function analyzeCalibration(run) {
  const { meta, series } = run;
  const cfg = meta.config;
  const t0 = meta.t0Ms / 1000;
  const sloTarget = Number(cfg.SLO_TARGET ?? 0.99);
  const steps = meta.profile.phases.filter((phase) => phase.name.startsWith('escalon-'));
  const back = meta.profile.phases.find((phase) => phase.name === 'retorno');

  const cpu = byLabel(series, 'cpu_cores', 'container');
  const mem = byLabel(series, 'memory_bytes', 'container');
  const pods = byLabel(series, 'pods_running', 'container');
  const cpuRequest = byLabel(series, 'cpu_request_cores', 'container');
  const cpuLimit = byLabel(series, 'cpu_limit_cores', 'container');
  const memRequest = byLabel(series, 'memory_request_bytes', 'container');
  const memLimit = byLabel(series, 'memory_limit_bytes', 'container');
  const queue = pick(series, 'queue_ready');
  const arrivals = pick(series, 'order_arrivals');
  const txByPhase = byLabel(series, 'k6_tx_by_phase', 'phase');
  const goodByPhase = byLabel(series, 'k6_tx_good_by_phase', 'phase');
  const p95ByPhase = byLabel(series, 'k6_tx_p95_by_phase', 'phase');

  // Se descarta el arranque de cada escalón: el sistema aún se está asentando.
  const SETTLE = 10;

  /**
   * Media por pod de un recurso en una ventana.
   * @param {Record<string, Point[]>} source @param {string} container @param {number} from @param {number} to
   */
  const perPod = (source, container, from, to) => {
    const series_ = combine(source[container] ?? [], pods[container] ?? [], (total, n) => (n > 0 ? total / n : NaN));
    return meanOver(series_, from, to);
  };

  const stepRows = steps.map((phase) => {
    const from = t0 + phase.start + SETTLE;
    const to = t0 + phase.end;
    const tx = lastValue(txByPhase[phase.name] ?? []) ?? 0;
    const good = lastValue(goodByPhase[phase.name] ?? []) ?? 0;
    const arrivalRate = meanOver(arrivals, from, to) ?? phase.rps;
    const queueStart = valueAt(queue, from) ?? 0;
    const queueEnd = valueAt(queue, to) ?? 0;
    const queueGrowth = (queueEnd - queueStart) / (to - from); // mensajes/s que se acumulan
    return {
      name: phase.name,
      rps: phase.rps,
      from,
      to,
      arrivalRate,
      goodRatio: tx > 0 ? good / tx : null,
      p95Ms: mulOrNull(lastValue(p95ByPhase[phase.name] ?? []), 1000),
      queueGrowth,
      queueEnd,
    };
  });

  /**
   * @param {{ container: string, kind: 'sync' | 'async', replicas: number, unit: string, cpuTargetKey: string, memTargetKey: string }} spec
   */
  const analyzeService = (spec) => {
    const cpuReq = lastValue(cpuRequest[spec.container] ?? []);
    const cpuLim = lastValue(cpuLimit[spec.container] ?? []);
    const memReq = lastValue(memRequest[spec.container] ?? []);
    const memLim = lastValue(memLimit[spec.container] ?? []);
    const cpuTarget = Number(cfg[spec.cpuTargetKey]) / 100;
    const memTarget = Number(cfg[spec.memTargetKey]) / 100;

    const rows = stepRows.map((row) => {
      const podsNow = meanOver(pods[spec.container] ?? [], row.from, row.to) ?? spec.replicas;
      // Trabajo que hizo cada pod en el escalón:
      //   síncrono  → órdenes que le llegaron
      //   asíncrono → mensajes consumidos = publicados − lo que se acumuló en la cola
      const throughput = spec.kind === 'sync' ? row.arrivalRate : Math.max(0, row.arrivalRate - Math.max(0, row.queueGrowth));
      const cpuCores = perPod(cpu, spec.container, row.from, row.to);
      const memBytes = perPod(mem, spec.container, row.from, row.to);
      const saturated =
        spec.kind === 'sync'
          ? row.goodRatio !== null && row.goodRatio < sloTarget
          : row.queueGrowth > RULES.queueGrowthRatio * Math.max(1, row.arrivalRate);
      return {
        step: row.name,
        offeredRps: row.rps,
        pods: podsNow,
        perPodRate: podsNow > 0 ? throughput / podsNow : null,
        cpuCores,
        cpuUtil: cpuCores !== null && cpuReq ? cpuCores / cpuReq : null,
        memBytes,
        memUtil: memBytes !== null && memReq ? memBytes / memReq : null,
        goodRatio: row.goodRatio,
        p95Ms: row.p95Ms,
        queueGrowth: row.queueGrowth,
        saturated,
      };
    });

    // Escalones sanos: hasta el primero saturado (sin incluirlo).
    const firstBad = rows.findIndex((row) => row.saturated);
    const healthy = (firstBad === -1 ? rows : rows.slice(0, firstBad)).filter((row) => row.perPodRate !== null);
    const knee = healthy.length > 0 ? healthy[healthy.length - 1] : null;
    const reachedSaturation = firstBad !== -1;

    const cpuFit = linearFit(healthy.filter((r) => r.cpuCores !== null).map((r) => ({ x: /** @type {number} */ (r.perPodRate), y: /** @type {number} */ (r.cpuCores) })));
    const memFit = linearFit(healthy.filter((r) => r.memBytes !== null).map((r) => ({ x: /** @type {number} */ (r.perPodRate), y: /** @type {number} */ (r.memBytes) })));

    const first = healthy[0] ?? null;
    const cpuSpan = first && knee && first.cpuUtil !== null && knee.cpuUtil !== null ? (knee.cpuUtil - first.cpuUtil) * 100 : null;
    const memSpan = first && knee && first.memUtil !== null && knee.memUtil !== null ? (knee.memUtil - first.memUtil) * 100 : null;

    // ¿La memoria se libera al volver a la carga inicial?
    let released = null;
    let memReturn = null;
    if (back && first && first.memBytes !== null) {
      memReturn = perPod(mem, spec.container, t0 + back.start + Math.min(30, (back.end - back.start) / 2), t0 + back.end);
      const peak = rows.reduce((max, r) => (r.memBytes !== null && r.memBytes > max ? r.memBytes : max), 0);
      const grew = peak - first.memBytes;
      if (memReturn !== null && grew > 0.05 * first.memBytes) released = Math.max(0, Math.min(1, (peak - memReturn) / grew));
    }

    const cpuUsable = cpuFit !== null && cpuFit.slope > 0 && cpuFit.r2 >= RULES.minR2 && cpuSpan !== null && cpuSpan >= RULES.minSpanPoints;
    const memTracks = memFit !== null && memFit.slope > 0 && memFit.r2 >= RULES.minR2 && memSpan !== null && memSpan >= RULES.minSpanPoints;
    const memUsable = memTracks && released !== null && released >= RULES.minReleased;

    /** @type {string[]} */
    const reasons = [];
    reasons.push(describeSignal('CPU', cpuFit, cpuSpan, cpuUsable));
    reasons.push(describeSignal('Memoria', memFit, memSpan, memTracks));
    if (memTracks && !memUsable) {
      reasons.push(
        released === null
          ? 'La memoria sigue a la carga pero no se pudo medir si se libera (falta el tramo de retorno): no se recomienda como señal.'
          : `La memoria sigue a la carga pero al bajar solo devolvió el ${pct(released)} de lo que creció: como señal dejaría las réplicas arriba (no hay scale-down).`,
      );
    }

    /** @type {'cpu' | 'memory' | 'cpu+memory'} */
    let metric = 'cpu';
    let confident = true;
    if (cpuUsable && memUsable) {
      const cpuAtKnee = (knee?.cpuUtil ?? 0) * 100;
      const memAtKnee = (knee?.memUtil ?? 0) * 100;
      if (Math.abs(cpuAtKnee - memAtKnee) < RULES.closeCallPoints) {
        metric = 'cpu+memory';
        reasons.push(`En el codo quedan cerca (CPU ${cpuAtKnee.toFixed(0)} %, memoria ${memAtKnee.toFixed(0)} % del request): conviene vigilar las dos; el HPA usa la que pida más réplicas.`);
      } else if (memAtKnee > cpuAtKnee) {
        metric = 'memory';
        reasons.push(`La memoria llega antes a su límite (${memAtKnee.toFixed(0)} % vs ${cpuAtKnee.toFixed(0)} % de CPU en el codo): es el recurso que restringe.`);
      } else {
        metric = 'cpu';
        reasons.push(`La CPU llega antes a su límite (${cpuAtKnee.toFixed(0)} % vs ${memAtKnee.toFixed(0)} % de memoria en el codo): es el recurso que restringe.`);
      }
    } else if (memUsable) {
      metric = 'memory';
      reasons.push('Solo la memoria sigue a la carga de forma utilizable.');
    } else if (cpuUsable) {
      metric = 'cpu';
      reasons.push('Solo la CPU sigue a la carga de forma utilizable.');
    } else {
      confident = false;
      reasons.push(
        'Ningún recurso sigue a la carga con claridad en este rango. Se deja CPU por defecto, pero es una señal débil para este servicio: anótalo, porque es justo el caso en que una señal de demanda (KEDA) tiene más que aportar. Si el servicio no llegó a saturar, repite con escalones más altos.',
      );
    }

    // Trabajo por pod en el punto de operación del HPA (para igualar a KEDA).
    const rateAtCpuTarget = cpuFit && cpuFit.slope > 0 && cpuReq ? (cpuTarget * cpuReq - cpuFit.intercept) / cpuFit.slope : null;
    const rateAtMemTarget = memFit && memFit.slope > 0 && memReq ? (memTarget * memReq - memFit.intercept) / memFit.slope : null;
    const candidates = [];
    if (metric.includes('cpu') && rateAtCpuTarget !== null && rateAtCpuTarget > 0) candidates.push(rateAtCpuTarget);
    if (metric.includes('memory') && rateAtMemTarget !== null && rateAtMemTarget > 0) candidates.push(rateAtMemTarget);
    let operatingRate = candidates.length > 0 ? Math.min(...candidates) : null;
    let operatingRateSource = 'ajuste lineal del recurso elegido';
    const kneeRate = knee?.perPodRate ?? null;
    if (operatingRate === null && kneeRate !== null) {
      operatingRate = 0.6 * kneeRate;
      operatingRateSource = '60 % del mayor ritmo sano observado (no hubo ajuste lineal utilizable)';
    }
    // El punto de operación no puede quedar por encima de lo que el pod demostró aguantar.
    if (operatingRate !== null && kneeRate !== null && reachedSaturation && operatingRate > kneeRate) {
      operatingRate = 0.8 * kneeRate;
      operatingRateSource = '80 % del codo (el ajuste lineal daba más de lo que el pod aguantó)';
    }

    return {
      container: spec.container,
      kind: spec.kind,
      unit: spec.unit,
      requests: { cpuCores: cpuReq, memBytes: memReq },
      limits: { cpuCores: cpuLim, memBytes: memLim },
      rows,
      reachedSaturation,
      knee: knee ? { step: knee.step, perPodRate: knee.perPodRate, cpuUtil: knee.cpuUtil, memUtil: knee.memUtil } : null,
      cpu: { fit: cpuFit, spanPoints: cpuSpan, usable: cpuUsable, costPerUnit: cpuFit?.slope ?? null },
      memory: { fit: memFit, spanPoints: memSpan, tracks: memTracks, released, returnBytes: memReturn, usable: memUsable },
      recommendation: { metric, confident, reasons },
      operatingRate,
      operatingRateSource,
    };
  };

  const order = analyzeService({
    container: 'order-service',
    kind: 'sync',
    replicas: Number(cfg.CAL_ORDER_REPLICAS ?? 2),
    unit: 'órdenes/s',
    cpuTargetKey: 'HPA_ORDER_CPU_TARGET',
    memTargetKey: 'HPA_ORDER_MEMORY_TARGET',
  });
  const makeline = analyzeService({
    container: 'makeline-service',
    kind: 'async',
    replicas: Number(cfg.CAL_MAKELINE_REPLICAS ?? 1),
    unit: 'mensajes/s',
    cpuTargetKey: 'HPA_MAKELINE_CPU_TARGET',
    memTargetKey: 'HPA_MAKELINE_MEMORY_TARGET',
  });

  // Tiers estáticos y dependencias: solo se comprueba que no estorben.
  const others = ['store-front', 'product-service', 'rabbitmq', 'mongodb'].map((container) => {
    const limit = lastValue(cpuLimit[container] ?? []);
    const memoryLimit = lastValue(memLimit[container] ?? []);
    let peakCpu = 0;
    let peakMem = 0;
    for (const row of stepRows) {
      peakCpu = Math.max(peakCpu, perPod(cpu, container, row.from, row.to) ?? 0);
      peakMem = Math.max(peakMem, perPod(mem, container, row.from, row.to) ?? 0);
    }
    const cpuOfLimit = limit ? peakCpu / limit : null;
    const memOfLimit = memoryLimit ? peakMem / memoryLimit : null;
    return { container, peakCpuCores: peakCpu, peakMemBytes: peakMem, cpuOfLimit, memOfLimit, tight: (cpuOfLimit ?? 0) > 0.8 || (memOfLimit ?? 0) > 0.8 };
  });

  return { runId: meta.runId, steps: stepRows, order, makeline, others, suggestions: suggest(cfg, order, makeline) };
}

/**
 * Valores sugeridos para config/experimento.env.
 * @param {Record<string, string>} cfg
 * @param {{ operatingRate: number | null, recommendation: { metric: string } }} order
 * @param {{ operatingRate: number | null, recommendation: { metric: string }, reachedSaturation: boolean }} makeline
 */
export function suggest(cfg, order, makeline) {
  /** @type {Record<string, string>} */
  const values = {};
  /** @type {string[]} */
  const notes = [];
  /** @type {string[]} */
  const warnings = [];
  values.HPA_ORDER_METRIC = order.recommendation.metric;
  values.HPA_MAKELINE_METRIC = makeline.recommendation.metric;

  const orderMin = Number(cfg.ORDER_MIN_REPLICAS);
  const orderMax = Number(cfg.ORDER_MAX_REPLICAS);
  const makelineMax = Number(cfg.MAKELINE_MAX_REPLICAS);

  if (order.operatingRate !== null && order.operatingRate >= 1) {
    const r = Math.floor(order.operatingRate);
    values.KEDA_ORDER_RPS_PER_POD = String(r);
    // Base: los pods mínimos a un tercio de su punto de operación.
    // Meseta: 4 pods en su punto. Ráfaga: 10 pods, o 2/3 del máximo si es menos.
    const spikePods = Math.min(10, Math.max(5, Math.floor(orderMax * 0.67)));
    const plateauPods = Math.min(4, spikePods - 1);
    values.RPS_BASE = String(Math.max(1, Math.round((orderMin * r) / 3)));
    values.RPS_PLATEAU = String(plateauPods * r);
    values.RPS_SPIKE = String(spikePods * r);
    notes.push(`Perfil dimensionado para que order-service necesite ${plateauPods} pods en la meseta y ${spikePods} en la ráfaga (máximo configurado: ${orderMax}).`);
  } else {
    warnings.push('No se pudo estimar el ritmo por pod de order-service: se conservan los valores actuales del perfil.');
  }

  if (makeline.operatingRate !== null && makeline.operatingRate >= 1) {
    const m = Math.floor(makeline.operatingRate);
    values.KEDA_MAKELINE_RATE_PER_POD = String(m);
    values.KEDA_MAKELINE_QUEUE_PER_POD = String(5 * m);
    const spike = Number(values.RPS_SPIKE ?? cfg.RPS_SPIKE);
    const need = Math.ceil(spike / m);
    if (need > makelineMax) {
      warnings.push(`La ráfaga (${spike} tx/s) pide ${need} pods de makeline-service y el máximo es ${makelineMax}. Sube MAKELINE_MAX_REPLICAS o el límite de CPU del pod; si no, la cola crecerá en ambos escenarios por falta de techo, no por la estrategia.`);
    } else if (need <= 1) {
      warnings.push(`Un solo pod de makeline-service alcanza para la ráfaga (${spike} tx/s): el tramo asíncrono no necesitará escalar y no dirá nada sobre las estrategias. Baja su límite de CPU o sube el perfil si quieres ponerlo a prueba.`);
    }
    if (!makeline.reachedSaturation) {
      warnings.push('makeline-service no llegó a saturar en la escalera: su ritmo por pod es una estimación por extrapolación, tómalo con cautela.');
    }
  } else {
    warnings.push('No se pudo estimar el ritmo por pod de makeline-service: se conservan sus umbrales actuales.');
  }
  return { values, notes, warnings };
}

/**
 * @param {string} name
 * @param {{ slope: number, r2: number } | null} fit
 * @param {number | null} span
 * @param {boolean} usable
 */
function describeSignal(name, fit, span, usable) {
  if (fit === null || span === null) return `${name}: sin datos suficientes para evaluarla.`;
  const verdict = usable ? 'sigue a la carga' : 'no sigue a la carga de forma utilizable';
  return `${name}: ${verdict} (R² = ${fit.r2.toFixed(2).replace('.', ',')}, se mueve ${span.toFixed(0)} puntos de utilización entre el primer escalón y el codo).`;
}

/** @param {number | null} v @param {number} factor */
function mulOrNull(v, factor) {
  return v === null ? null : v * factor;
}

/** @param {number} ratio */
function pct(ratio) {
  return `${(ratio * 100).toFixed(0)} %`;
}
