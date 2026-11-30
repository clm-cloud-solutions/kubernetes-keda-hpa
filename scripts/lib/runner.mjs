// @ts-check
// Ciclo completo de una corrida: dejar el sistema en un estado conocido,
// aplicar la estrategia, lanzar k6, esperar y exportar todo a results/.
// Lo usan `run`, `smoke` y `calibrate`.
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildCalibrationProfile, buildPurchaseProfile, phaseAt } from '../../loadtest/k6/perfil.js';
import { ROOT, int } from './env.mjs';
import { applyText, currentContext, deleteText, ensureNamespace, kubeJson, kubeJsonOrNull, kubectl, waitFor, waitRollout } from './kube.mjs';
import { range, withPrometheus } from './prom.mjs';
import { buildQueries } from './queries.mjs';
import { LabError, countdown, log, sleep } from './sh.mjs';
import { renderK6Job, renderStrategy } from './strategies.mjs';

const NS = 'tienda';
const NS_LOAD = 'loadtest';
const AUTOSCALED = ['order-service', 'makeline-service'];

/**
 * @typedef {object} RunSpec
 * @property {string} runId
 * @property {'hpa' | 'keda' | 'ninguna'} strategy
 * @property {'compras' | 'calibracion'} mode
 * @property {Record<string, string>} exp        experimento.env ya con los ajustes de esta corrida
 * @property {Record<string, string>} lab
 * @property {{ order: number, makeline: number }} replicas  réplicas iniciales
 * @property {string} title
 */

/**
 * @param {RunSpec} spec
 * @returns {Promise<string>} carpeta de resultados
 */
export async function executeRun(spec) {
  const profile = spec.mode === 'calibracion' ? buildCalibrationProfile(spec.exp) : buildPurchaseProfile(spec.exp);
  const dir = join(ROOT, 'results', spec.runId);
  mkdirSync(dir, { recursive: true });
  const context = currentContext();

  log.step(`${spec.title}  [${spec.runId}]`);
  log.info(`Clúster: ${context}`);
  log.info(`Duración de la carga: ${Math.round(profile.totalSeconds / 60)} min ${Math.round(profile.totalSeconds % 60)} s · resultados en results/${spec.runId}/`);

  preconditions();

  log.step('1/6  Estado inicial conocido');
  resetState(spec);

  log.step('2/6  Estrategia de escalado');
  let manifest = '';
  if (spec.strategy === 'ninguna') {
    log.info('Sin autoscaler: réplicas fijas durante toda la prueba.');
  } else {
    manifest = renderStrategy(spec.strategy, spec.exp);
    writeFileSync(join(dir, 'estrategia.yaml'), manifest);
    applyText(manifest);
    await waitStrategyActive(spec.strategy);
  }
  await countdown(int(spec.exp, 'SETTLE_SECONDS'), 'que el sistema se asiente antes de cargar');

  log.step('3/6  Carga con k6');
  uploadScripts();
  const jobName = `k6-${spec.runId}`;
  applyText(renderK6Job({ runId: spec.runId, strategy: spec.strategy, image: spec.lab.K6_IMAGE, exp: spec.exp, mode: spec.mode }));
  const launchedAt = Date.now();
  /** @type {{ t0Ms: number | null, exitCode: number | null, summary: any, log: string }} */
  let k6 = { t0Ms: null, exitCode: null, summary: null, log: '' };
  try {
    await followJob(jobName, profile, dir, launchedAt);
  } finally {
    k6 = collectK6(jobName, dir);
  }

  const t0Ms = k6.t0Ms ?? launchedAt + 15_000;
  if (k6.t0Ms === null) log.warn('No encontré LAB_T0_MS en el log de k6: uso la hora de lanzamiento + 15 s como inicio (las fases pueden quedar corridas unos segundos).');
  const tEndMs = t0Ms + profile.totalSeconds * 1000;

  log.step('4/6  Exportar métricas');
  const waitMs = tEndMs + 75_000 - Date.now();
  if (waitMs > 0) await countdown(Math.ceil(waitMs / 1000), 'que Prometheus recoja las últimas muestras');
  const step = int(spec.exp, 'EXPORT_STEP_SECONDS');
  const queries = buildQueries(spec.runId);
  /** @type {Record<string, any>} */
  const series = {};
  await withPrometheus(async (base) => {
    for (const [name, def] of Object.entries(queries)) {
      series[name] = await range(base, def.query, Math.floor(t0Ms / 1000) - 60, Math.ceil(tEndMs / 1000) + 60, step);
    }
  });
  writeFileSync(join(dir, 'series.json'), JSON.stringify(series));
  const empty = Object.entries(queries)
    .filter(([name, def]) => !def.optional && series[name].length === 0)
    .map(([name]) => name);
  log.ok(`${Object.keys(series).length} series exportadas`);
  if (empty.length > 0) log.warn(`Vacías: ${empty.join(', ')}. Corre \`make check\` para diagnosticar.`);

  log.step('5/6  Evidencia de Kubernetes');
  saveKubernetesEvidence(dir);

  const meta = {
    runId: spec.runId,
    strategy: spec.strategy,
    mode: spec.mode,
    title: spec.title,
    createdAt: new Date().toISOString(),
    context,
    t0Ms,
    t0Source: k6.t0Ms === null ? 'estimado' : 'k6',
    tEndMs,
    k6ExitCode: k6.exitCode,
    config: spec.exp,
    lab: spec.lab,
    profile,
    emptySeries: empty,
  };
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2));

  log.step('6/6  Limpieza');
  if (manifest) deleteText(manifest);
  kubectl(['-n', NS_LOAD, 'delete', 'job', jobName, '--ignore-not-found'], { capture: true, allowFail: true });
  log.ok('Estrategia y Job eliminados; la tienda queda sin autoscaler.');

  if (k6.exitCode !== null && k6.exitCode !== 0 && k6.exitCode !== 99) {
    throw new LabError(`k6 terminó con código ${k6.exitCode}. Revisa results/${spec.runId}/k6.log; los datos exportados pueden estar incompletos.`);
  }
  return dir;
}

function preconditions() {
  for (const name of AUTOSCALED) {
    if (kubeJsonOrNull(['-n', NS, 'get', 'deployment', name]) === null) throw new LabError(`No existe el Deployment ${name} en ${NS}. Despliega la tienda primero: make app`);
  }
  if (kubeJsonOrNull(['-n', 'monitoring', 'get', 'deployment', 'prometheus']) === null) throw new LabError('No existe Prometheus en el namespace monitoring. Instala la plataforma primero: make platform');
  const running = kubeJsonOrNull(['-n', NS_LOAD, 'get', 'jobs', '-l', 'app=k6']);
  const active = (running?.items ?? []).filter((/** @type {any} */ job) => (job.status?.active ?? 0) > 0);
  if (active.length > 0) throw new LabError(`Ya hay una prueba en curso (${active[0].metadata.name}). Espera a que termine o bórrala: make clean`);
}

/**
 * Lleva la tienda a un punto de partida idéntico en cada corrida: sin
 * autoscalers, réplicas iniciales, pods recién creados, cola y base vacías.
 * @param {RunSpec} spec
 */
function resetState(spec) {
  removeStrategies(spec.exp);
  kubectl(['-n', NS, 'scale', 'deployment/order-service', `--replicas=${spec.replicas.order}`], { capture: true });
  kubectl(['-n', NS, 'scale', 'deployment/makeline-service', `--replicas=${spec.replicas.makeline}`], { capture: true });
  kubectl(['-n', NS, 'rollout', 'restart', 'deployment/order-service', 'deployment/makeline-service'], { capture: true });
  for (const name of AUTOSCALED) waitRollout(NS, `deployment/${name}`, 300);
  log.ok(`order-service = ${spec.replicas.order} réplicas, makeline-service = ${spec.replicas.makeline} (pods nuevos)`);
  const purge = kubectl(['-n', NS, 'exec', 'rabbitmq-0', '--', 'rabbitmqctl', 'purge_queue', 'orders'], { capture: true, allowFail: true });
  if (purge.status === 0) log.ok('Cola orders vacía');
  else log.warn(`No pude vaciar la cola orders (${firstLine(purge.stderr || purge.stdout)}). Si aún no existe, la crea order-service al arrancar.`);
  const drop = kubectl(['-n', NS, 'exec', 'mongodb-0', '--', 'mongosh', '--quiet', 'orderdb', '--eval', 'db.orders.drop()'], { capture: true, allowFail: true });
  if (drop.status === 0) log.ok('Colección de órdenes vacía');
  else log.warn(`No pude vaciar la colección de órdenes (${firstLine(drop.stderr || drop.stdout)}).`);
}

/**
 * Quita cualquier HPA o ScaledObject de la tienda (de ambas estrategias).
 * @param {Record<string, string>} exp
 */
export function removeStrategies(exp) {
  for (const strategy of /** @type {const} */ (['keda', 'hpa'])) {
    const result = kubectl(['delete', '-f', '-', '--ignore-not-found', '--wait=true'], { input: renderStrategy(strategy, exp), capture: true, allowFail: true });
    // Si KEDA no está instalado, sus CRD no existen y kubectl se queja: es esperable.
    if (result.status !== 0 && !/no matches for kind|resource mapping not found/i.test(result.stderr)) log.warn(firstLine(result.stderr));
  }
  log.ok('Sin autoscalers en la tienda');
}

/** @param {'hpa' | 'keda'} strategy */
async function waitStrategyActive(strategy) {
  if (strategy === 'keda') {
    await waitFor(
      'ScaledObjects listos',
      () => {
        const list = kubeJsonOrNull(['-n', NS, 'get', 'scaledobjects.keda.sh']);
        const items = list?.items ?? [];
        return items.length >= AUTOSCALED.length && items.every((/** @type {any} */ item) => condition(item, 'Ready'));
      },
      { timeoutSeconds: 180 },
    );
  }
  try {
    await waitFor(
      'los HPA ya reciben su métrica',
      () => {
        const items = kubeJson(['-n', NS, 'get', 'hpa']).items ?? [];
        return items.length >= AUTOSCALED.length && items.every((/** @type {any} */ item) => condition(item, 'ScalingActive') && condition(item, 'AbleToScale'));
      },
      { timeoutSeconds: 240 },
    );
  } catch (error) {
    kubectl(['-n', NS, 'describe', 'hpa'], { allowFail: true });
    throw new LabError(
      `${/** @type {Error} */ (error).message}\n  Arriba está el detalle de los HPA. Causas habituales: metrics-server sin datos todavía (reintenta en un minuto), ` +
        'Prometheus o RabbitMQ inalcanzables desde KEDA, o una consulta que no devuelve nada.',
    );
  }
}

/** @param {any} item @param {string} type */
function condition(item, type) {
  return (item.status?.conditions ?? []).some((/** @type {any} */ c) => c.type === type && c.status === 'True');
}

/** Sube los scripts de k6 como ConfigMap (se reemplaza en cada corrida). */
function uploadScripts() {
  ensureNamespace(NS_LOAD);
  const configMap = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: 'k6-scripts', namespace: NS_LOAD },
    data: {
      'compras.js': readFileSync(join(ROOT, 'loadtest/k6/compras.js'), 'utf8'),
      'perfil.js': readFileSync(join(ROOT, 'loadtest/k6/perfil.js'), 'utf8'),
    },
  };
  kubectl(['apply', '-f', '-'], { input: JSON.stringify(configMap), capture: true });
}

/**
 * Espera a que el Job termine, mostrando el avance y guardando una foto de los
 * HPA cada 15 s (evidencia legible además de las series de Prometheus).
 * @param {string} jobName
 * @param {{ phases: any[], totalSeconds: number }} profile
 * @param {string} dir
 * @param {number} launchedAt
 */
async function followJob(jobName, profile, dir, launchedAt) {
  const timeline = join(dir, 'hpa-linea-de-tiempo.txt');
  const deadline = launchedAt + (profile.totalSeconds + 420) * 1000;
  let lastPrint = 0;
  let started = false;
  for (;;) {
    const job = kubeJsonOrNull(['-n', NS_LOAD, 'get', 'job', jobName]);
    const status = job?.status ?? {};
    if ((status.succeeded ?? 0) > 0) {
      log.ok('k6 terminó');
      return;
    }
    if ((status.failed ?? 0) > 0) {
      log.err('El Job de k6 falló (el log queda en k6.log)');
      return;
    }
    if (Date.now() > deadline) throw new LabError(`El Job ${jobName} no terminó a tiempo. Mira: kubectl -n ${NS_LOAD} describe job ${jobName}`);

    if (!started && (status.active ?? 0) > 0 && (status.ready ?? 0) > 0) {
      started = true;
      log.ok('k6 en marcha');
    }
    const now = Date.now();
    const elapsed = Math.max(0, (now - launchedAt) / 1000 - 15);
    const hpa = kubectl(['-n', NS, 'get', 'hpa', '--no-headers'], { capture: true, allowFail: true }).stdout.trim();
    const deploys = kubeJsonOrNull(['-n', NS, 'get', 'deployments']);
    /** @param {string} name */
    const ready = (name) => deploys?.items?.find((/** @type {any} */ d) => d.metadata.name === name)?.status?.readyReplicas ?? 0;
    appendFileSync(timeline, `── ${new Date(now).toISOString()}  t≈${Math.round(elapsed)}s  order=${ready('order-service')} makeline=${ready('makeline-service')}\n${hpa || '(sin HPA)'}\n`);
    if (started && now - lastPrint >= 30_000) {
      lastPrint = now;
      log.info(`  t≈${clock(elapsed)}  fase: ${phaseAt(profile.phases, elapsed)}  ·  order-service: ${ready('order-service')}  ·  makeline-service: ${ready('makeline-service')}`);
    }
    await sleep(15_000);
  }
}

/**
 * Recupera el log de k6 y extrae inicio real, código de salida y resumen.
 * @param {string} jobName
 * @param {string} dir
 */
function collectK6(jobName, dir) {
  const logs = kubectl(['-n', NS_LOAD, 'logs', `job/${jobName}`, '--tail=-1'], { capture: true, allowFail: true });
  const text = logs.stdout ?? '';
  writeFileSync(join(dir, 'k6.log'), text);
  const t0 = text.match(/LAB_T0_MS=(\d{10,})/);
  const exit = text.match(/LAB_K6_EXIT_CODE=(\d+)/);
  const summary = text.match(/---LAB-SUMMARY-BEGIN---\s*([\s\S]*?)\s*---LAB-SUMMARY-END---/);
  let parsed = null;
  if (summary && summary[1].trim() !== '') {
    try {
      parsed = JSON.parse(summary[1]);
      writeFileSync(join(dir, 'k6-resumen.json'), JSON.stringify(parsed, null, 2));
    } catch {
      log.warn('El resumen JSON de k6 no se pudo interpretar (queda en k6.log).');
    }
  }
  return { t0Ms: t0 ? Number(t0[1]) : null, exitCode: exit ? Number(exit[1]) : null, summary: parsed, log: text };
}

/** @param {string} dir */
function saveKubernetesEvidence(dir) {
  /** @param {string} file @param {string[]} args */
  const save = (file, args) => {
    const result = kubectl(args, { capture: true, allowFail: true });
    writeFileSync(join(dir, file), result.stdout || result.stderr || '');
  };
  save('hpa-describe.txt', ['-n', NS, 'describe', 'hpa']);
  save('eventos.json', ['-n', NS, 'get', 'events', '--sort-by=.lastTimestamp', '-o', 'json']);
  save('pods.json', ['-n', NS, 'get', 'pods', '-o', 'json']);
  save('nodos.txt', ['get', 'nodes', '-L', 'lab/pool', '-o', 'wide']);
  log.ok('HPA, eventos, pods y nodos guardados');
}

/** @param {string} text */
function firstLine(text) {
  return (text ?? '').trim().split('\n')[0] ?? '';
}

/** @param {number} seconds */
function clock(seconds) {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
