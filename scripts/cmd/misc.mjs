// @ts-check
// Comandos auxiliares: render, status, check, clean, diagrams.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPurchaseProfile, targetRateAt } from '../../loadtest/k6/perfil.js';
import { buildDiagrams } from '../docs/diagrams.mjs';
import { ROOT, loadConfig } from '../lib/env.mjs';
import { currentContext, kubeJsonOrNull, kubectl } from '../lib/kube.mjs';
import { instant, range, withPrometheus } from '../lib/prom.mjs';
import { buildQueries } from '../lib/queries.mjs';
import { removeStrategies } from '../lib/runner.mjs';
import { LabError, log } from '../lib/sh.mjs';
import { STRATEGIES, renderStrategy } from '../lib/strategies.mjs';

/** Imprime el manifiesto final de una estrategia (sin aplicarlo). */
export async function renderCommand(/** @type {string | undefined} */ strategy) {
  if (!strategy || !STRATEGIES.includes(/** @type {any} */ (strategy))) throw new LabError('Uso: node scripts/lab.mjs render <hpa|keda>');
  const { exp } = loadConfig();
  process.stdout.write(renderStrategy(/** @type {'hpa' | 'keda'} */ (strategy), exp));
}

export async function status() {
  log.step(`Estado — ${currentContext()}`);
  kubectl(['get', 'nodes', '-L', 'lab/pool'], { allowFail: true });
  console.log('');
  kubectl(['-n', 'tienda', 'get', 'deployments,statefulsets'], { allowFail: true });
  console.log('');
  kubectl(['-n', 'tienda', 'get', 'hpa'], { allowFail: true });
  if (kubeJsonOrNull(['get', 'crd', 'scaledobjects.keda.sh']) !== null) kubectl(['-n', 'tienda', 'get', 'scaledobjects.keda.sh'], { allowFail: true });
  console.log('');
  kubectl(['-n', 'loadtest', 'get', 'jobs'], { allowFail: true });
  if (kubeJsonOrNull(['-n', 'monitoring', 'get', 'deployment', 'prometheus']) === null) return;
  await withPrometheus(async (base) => {
    const queue = await instant(base, 'sum(rabbitmq_queue_messages_ready{queue="orders"})');
    const arrivals = await instant(base, 'sum(rate(hubble_http_requests_total{destination_namespace="tienda",destination_workload="order-service",method="POST"}[1m]))');
    log.info(`Cola orders: ${queue[0]?.value[1] ?? 'sin dato'} mensajes · llegadas a order-service: ${Number(arrivals[0]?.value[1] ?? 0).toFixed(1)} órdenes/s`);
  });
}

/**
 * Revisa qué consultas del catálogo tuvieron datos en los últimos minutos.
 * @param {{ minutes: number, run?: string }} options
 */
export async function check(options) {
  const minutes = options.minutes;
  log.step(`Métricas en Prometheus (últimos ${minutes} min)`);
  // Sin id de corrida se aceptan las series de k6 de cualquier corrida.
  const queries = buildQueries(options.run ?? '__any__');
  const end = Math.floor(Date.now() / 1000);
  const start = end - minutes * 60;
  let missing = 0;
  await withPrometheus(async (base) => {
    const targets = await instant(base, 'up');
    for (const target of targets) {
      const label = `${target.metric.job}${target.metric.node ? ` @ ${target.metric.node}` : ''}`;
      if (target.value[1] === '1') log.ok(`target ${label}`);
      else {
        missing += 1;
        log.err(`target ${label} caído (Prometheus → Status → Targets tiene el motivo)`);
      }
    }
    console.log('');
    for (const [name, def] of Object.entries(queries)) {
      const query = options.run ? def.query : def.query.replaceAll('run_id="__any__"', 'run_id=~".+"');
      const result = await range(base, query, start, end, 15);
      const has = result.some((entry) => entry.values.length > 0);
      if (has) log.ok(`${name} — ${def.help}`);
      else if (def.optional) log.info(`· ${name} vacía (opcional) — ${def.help}`);
      else if (def.needsLoad) log.warn(`${name} vacía — ${def.help}. Normal si no hubo carga en este periodo.`);
      else {
        missing += 1;
        log.err(`${name} VACÍA — ${def.help}`);
      }
    }
  });
  if (missing > 0) throw new LabError(`${missing} problema(s). Los nombres de métricas viven en scripts/lib/queries.mjs.`);
  log.ok('Todo lo que no depende de la carga está llegando.');
}

/** Quita autoscalers y pruebas pendientes; deja la tienda en reposo. */
export async function clean() {
  const { exp } = loadConfig();
  log.step('Limpieza');
  removeStrategies(exp);
  kubectl(['-n', 'loadtest', 'delete', 'jobs', '-l', 'app=k6', '--ignore-not-found'], { allowFail: true });
  kubectl(['-n', 'tienda', 'scale', 'deployment/order-service', `--replicas=${exp.ORDER_MIN_REPLICAS}`], { allowFail: true });
  kubectl(['-n', 'tienda', 'scale', 'deployment/makeline-service', `--replicas=${exp.MAKELINE_MIN_REPLICAS}`], { allowFail: true });
  log.ok('Tienda en reposo, sin autoscaler ni pruebas en curso.');
}

/**
 * Regenera los diagramas de docs/img con la configuración actual.
 * No necesita clúster.
 */
export async function diagrams() {
  const { lab, exp } = loadConfig();
  log.step('Diagramas de la documentación');
  let files;
  try {
    // Las réplicas de los niveles fijos están en los manifiestos de app/, no en config/.
    const replicasOf = (/** @type {string} */ file) => Number(/^\s{2}replicas:\s*(\d+)/m.exec(readFileSync(join(ROOT, 'app', file), 'utf8'))?.[1]);
    const fixed = { storeFront: replicasOf('store-front.yaml'), productService: replicasOf('product-service.yaml') };
    if (!(fixed.storeFront > 0 && fixed.productService > 0)) throw new Error('No encontré `replicas:` en app/store-front.yaml o app/product-service.yaml.');
    files = buildDiagrams(lab, exp, buildPurchaseProfile(exp), targetRateAt, fixed);
  } catch (error) {
    throw new LabError(error instanceof Error ? error.message : String(error));
  }
  const dir = join(ROOT, 'docs', 'img');
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
    log.ok(`docs/img/${name}`);
  }
  log.info('Se ven en el README y en docs/. Los números salen de config/: vuelve a generarlos si cambias el perfil o las réplicas.');
}
