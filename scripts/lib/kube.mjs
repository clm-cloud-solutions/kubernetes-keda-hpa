// @ts-check
// Envoltorios de kubectl y helm. Todos hablan con el clúster del laboratorio
// y con ninguno más: llevan el contexto que fijó el candado (cluster.mjs).
import { spawn } from 'node:child_process';
import { pinnedContext, withContext } from './cluster.mjs';
import { LabError, log, run, sleep } from './sh.mjs';

/**
 * Contexto fijado por el candado. Si falta, no se ejecuta nada: es preferible
 * un error a un comando contra el clúster que kubectl tenga activo.
 */
function labContext() {
  const context = pinnedContext();
  if (!context) throw new LabError('Error interno: este comando toca el clúster sin haber pasado por el candado de contexto (requireLabContext). No ejecuté nada.');
  return context;
}

/**
 * @param {string[]} args
 * @param {import('./sh.mjs').RunOptions} [options]
 */
export function kubectl(args, options = {}) {
  return run('kubectl', withContext(args, labContext()), options);
}

/**
 * kubectl … -o json, ya parseado.
 * @param {string[]} args
 * @returns {any}
 */
export function kubeJson(args) {
  const { stdout } = kubectl([...args, '-o', 'json'], { capture: true });
  return JSON.parse(stdout);
}

/**
 * Igual que kubeJson pero devuelve null si el recurso (o su CRD) no existe.
 * @param {string[]} args
 * @returns {any | null}
 */
export function kubeJsonOrNull(args) {
  const result = kubectl([...args, '-o', 'json'], { capture: true, allowFail: true });
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return null;
  }
}

/** @param {string} yaml */
export function applyText(yaml) {
  kubectl(['apply', '-f', '-'], { input: yaml });
}

/** @param {string} yaml */
export function deleteText(yaml) {
  kubectl(['delete', '-f', '-', '--ignore-not-found', '--wait=true'], { input: yaml, allowFail: true });
}

/** @param {string} namespace */
export function ensureNamespace(namespace) {
  const exists = kubectl(['get', 'namespace', namespace], { capture: true, allowFail: true }).status === 0;
  if (!exists) kubectl(['create', 'namespace', namespace]);
}

/**
 * @param {string} namespace
 * @param {string} resource  p. ej. deployment/order-service
 * @param {number} [timeoutSeconds]
 */
export function waitRollout(namespace, resource, timeoutSeconds = 300) {
  kubectl(['-n', namespace, 'rollout', 'status', resource, `--timeout=${timeoutSeconds}s`]);
}

/** Contexto del clúster del laboratorio (deja constancia de contra qué clúster se corrió). */
export function currentContext() {
  return labContext();
}

/**
 * helm upgrade --install con espera.
 * @param {{ release: string, chart: string, namespace: string, version?: string, values?: string, set?: Record<string, string>, timeout?: string }} spec
 */
export function helmInstall(spec) {
  const args = ['upgrade', '--install', spec.release, spec.chart, '--namespace', spec.namespace, '--create-namespace', '--wait', '--timeout', spec.timeout ?? '10m'];
  if (spec.version) args.push('--version', spec.version);
  if (spec.values) args.push('-f', spec.values);
  for (const [key, value] of Object.entries(spec.set ?? {})) args.push('--set', `${key}=${value}`);
  args.push('--kube-context', labContext());
  run('helm', args);
}

/**
 * Abre un port-forward a un Service, ejecuta `fn(urlBase)` y lo cierra.
 * Puerto local aleatorio, para no chocar con nada que ya esté escuchando.
 * @template T
 * @param {string} namespace
 * @param {string} service
 * @param {number} remotePort
 * @param {(baseUrl: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withPortForward(namespace, service, remotePort, fn) {
  const child = spawn('kubectl', withContext(['-n', namespace, 'port-forward', `svc/${service}`, `:${remotePort}`], labContext()), { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  try {
    const port = await new Promise((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => reject(new LabError(`El port-forward a ${namespace}/${service} no respondió en 20 s. ${stderr.trim()}`)), 20_000);
      child.stdout.on('data', (chunk) => {
        buffer += String(chunk);
        const match = buffer.match(/Forwarding from 127\.0\.0\.1:(\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new LabError(`kubectl port-forward a ${namespace}/${service} terminó (código ${code}). ${stderr.trim()}`));
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    await sleep(300);
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    child.kill();
  }
}

/**
 * Espera a que una condición sea cierta, consultando cada `everySeconds`.
 * @param {string} what            descripción para los mensajes
 * @param {() => boolean | Promise<boolean>} check
 * @param {{ timeoutSeconds?: number, everySeconds?: number }} [options]
 */
export async function waitFor(what, check, options = {}) {
  const timeout = options.timeoutSeconds ?? 300;
  const every = options.everySeconds ?? 5;
  const deadline = Date.now() + timeout * 1000;
  let announced = false;
  for (;;) {
    if (await check()) {
      log.ok(what);
      return;
    }
    if (Date.now() > deadline) throw new LabError(`Se agotó el tiempo (${timeout}s) esperando: ${what}`);
    if (!announced) {
      log.info(`Esperando: ${what}…`);
      announced = true;
    }
    await sleep(every * 1000);
  }
}
