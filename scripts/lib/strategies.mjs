// @ts-check
// Construcción de los manifiestos de cada estrategia a partir de la configuración.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, int } from './env.mjs';
import { LabError } from './sh.mjs';
import { render } from './template.mjs';

export const STRATEGIES = /** @type {const} */ (['hpa', 'keda']);

/**
 * Bloque `metrics` de un HPA según la métrica elegida para el servicio.
 * @param {string} choice     cpu | memory | cpu+memory
 * @param {string} container  contenedor a medir
 * @param {number} cpuTarget  % del request de CPU
 * @param {number} memTarget  % del request de memoria
 * @param {string} key        nombre de la variable, para el mensaje de error
 */
export function hpaMetrics(choice, container, cpuTarget, memTarget, key) {
  const wanted = String(choice ?? '')
    .toLowerCase()
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  const valid = ['cpu', 'memory'];
  if (wanted.length === 0 || wanted.some((part) => !valid.includes(part)) || new Set(wanted).size !== wanted.length) {
    throw new LabError(`${key}="${choice}" no es válido. Usa cpu, memory o cpu+memory.`);
  }
  return wanted.map((name) => ({
    type: 'ContainerResource',
    containerResource: {
      name,
      container,
      target: { type: 'Utilization', averageUtilization: name === 'cpu' ? cpuTarget : memTarget },
    },
  }));
}

/**
 * Variables para las plantillas de autoscaling/.
 * @param {Record<string, string>} exp
 */
export function strategyVars(exp) {
  const order = hpaMetrics(exp.HPA_ORDER_METRIC, 'order-service', int(exp, 'HPA_ORDER_CPU_TARGET'), int(exp, 'HPA_ORDER_MEMORY_TARGET'), 'HPA_ORDER_METRIC');
  const makeline = hpaMetrics(
    exp.HPA_MAKELINE_METRIC,
    'makeline-service',
    int(exp, 'HPA_MAKELINE_CPU_TARGET'),
    int(exp, 'HPA_MAKELINE_MEMORY_TARGET'),
    'HPA_MAKELINE_METRIC',
  );
  for (const key of ['ORDER_MIN_REPLICAS', 'ORDER_MAX_REPLICAS', 'MAKELINE_MIN_REPLICAS', 'MAKELINE_MAX_REPLICAS']) int(exp, key);
  if (int(exp, 'ORDER_MIN_REPLICAS') < 1 || int(exp, 'MAKELINE_MIN_REPLICAS') < 1) {
    throw new LabError('Las réplicas mínimas deben ser ≥ 1: el HPA nativo no escala a cero y la comparación dejaría de ser pareja.');
  }
  return {
    ...exp,
    // JSON es YAML válido: se inserta tal cual en `metrics:`.
    HPA_ORDER_METRICS: JSON.stringify(order),
    HPA_MAKELINE_METRICS: JSON.stringify(makeline),
  };
}

/**
 * Manifiesto final de una estrategia.
 * @param {'hpa' | 'keda'} strategy
 * @param {Record<string, string>} exp
 */
export function renderStrategy(strategy, exp) {
  const file = strategy === 'hpa' ? 'autoscaling/hpa/hpa.yaml' : 'autoscaling/keda/keda.yaml';
  return render(readFileSync(join(ROOT, file), 'utf8'), strategyVars(exp), file);
}

/**
 * Variables que recibe k6 (todo experimento.env más el modo).
 * @param {Record<string, string>} exp
 * @param {'compras' | 'calibracion'} mode
 */
export function k6Env(exp, mode) {
  const env = [
    { name: 'LAB_MODE', value: mode },
    { name: 'K6_PROMETHEUS_RW_SERVER_URL', value: 'http://prometheus.monitoring.svc.cluster.local:9090/api/v1/write' },
    { name: 'K6_PROMETHEUS_RW_PUSH_INTERVAL', value: '5s' },
    { name: 'K6_PROMETHEUS_RW_TREND_STATS', value: 'p(50),p(95),p(99),avg,max' },
    { name: 'K6_PROMETHEUS_RW_STALE_MARKERS', value: 'true' },
  ];
  for (const [name, value] of Object.entries(exp)) env.push({ name, value: String(value) });
  return env;
}

/**
 * Job de k6 listo para aplicar.
 * @param {{ runId: string, strategy: string, image: string, exp: Record<string, string>, mode: 'compras' | 'calibracion' }} spec
 */
export function renderK6Job(spec) {
  const file = 'loadtest/k6-job.yaml';
  return render(
    readFileSync(join(ROOT, file), 'utf8'),
    {
      RUN_ID: spec.runId,
      STRATEGY: spec.strategy,
      K6_IMAGE: spec.image,
      K6_ENV: JSON.stringify(k6Env(spec.exp, spec.mode)),
    },
    file,
  );
}
