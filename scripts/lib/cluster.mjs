// @ts-check
// Candado de contexto: el CLI solo actúa sobre el clúster que creó `infra-up`.
//
// Sin esto, `platform`, `app`, `agent` o `clean` actuarían sobre el contexto
// que kubectl tenga activo en ese momento, sea cual sea. El candado hace tres
// cosas:
//   1. `infra-up` anota en config/cluster.env qué contexto y qué servidor
//      corresponden al clúster que acaba de crear Terraform.
//   2. Antes de cualquier comando que toque el clúster se comprueba que el
//      kubeconfig siga diciendo lo mismo y que kubectl apunte ahí. Si no, el
//      comando se niega a correr.
//   3. Cada llamada a kubectl y a Helm lleva el contexto fijado, de modo que
//      cambiar de contexto en otra terminal a mitad de una corrida no desvía
//      nada.
//
// El archivo no admite sustitutos por variable de entorno, a propósito: la
// única forma de registrar un clúster es crearlo con `infra-up`.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, parseEnv } from './env.mjs';
import { LabError, run } from './sh.mjs';

export const CLUSTER_FILE = join(ROOT, 'config', 'cluster.env');

/** Comandos del CLI que hablan con el clúster. Todos pasan por el candado. */
export const CLUSTER_COMMANDS = new Set(['platform', 'app', 'agent', 'smoke', 'check', 'calibrate', 'run', 'status', 'clean']);

/**
 * @typedef {{ context: string, server: string }} LabCluster
 * @typedef {{ current: string, contexts: Record<string, string> }} Kubeconfig
 *   current: contexto activo · contexts: nombre de contexto → URL del servidor
 */

/** @type {string | null} Contexto fijado para esta ejecución del CLI. */
let pinned = null;

/** Contexto fijado, o null si el comando aún no pasó por el candado. */
export function pinnedContext() {
  return pinned;
}

/**
 * Antepone --context a los argumentos de kubectl.
 * @param {string[]} args
 * @param {string | null} context
 */
export function withContext(args, context) {
  return context ? [`--context=${context}`, ...args] : args;
}

/**
 * Reduce la salida de `kubectl config view -o json` a lo que interesa aquí.
 * @param {any} config
 * @returns {Kubeconfig}
 */
export function parseKubeconfig(config) {
  /** @type {Map<string, string>} */
  const servers = new Map();
  for (const entry of config?.clusters ?? []) servers.set(entry.name, entry.cluster?.server ?? '');
  /** @type {Record<string, string>} */
  const contexts = {};
  for (const entry of config?.contexts ?? []) contexts[entry.name] = servers.get(entry.context?.cluster) ?? '';
  return { current: config?.['current-context'] ?? '', contexts };
}

/**
 * Motivo por el que NO se debe tocar el clúster, o null si todo coincide.
 * @param {LabCluster | null} recorded  lo que anotó infra-up
 * @param {Kubeconfig} kube             lo que dice el kubeconfig ahora
 * @returns {string | null}
 */
export function contextProblem(recorded, kube) {
  if (!recorded) {
    return [
      'No sé cuál es el clúster del laboratorio: falta config/cluster.env.',
      'Lo escribe `infra-up` al crear el clúster. Si el clúster ya existe, volver a ejecutar `infra-up` no cambia nada en Azure: renueva las credenciales y vuelve a escribir ese archivo.',
      'No toqué nada.',
    ].join('\n  ');
  }
  if (!(recorded.context in kube.contexts)) {
    return [
      `El contexto del laboratorio («${recorded.context}») no está en tu kubeconfig.`,
      'Vuelve a obtener las credenciales con `infra-up`. No toqué nada.',
    ].join('\n  ');
  }
  if (kube.contexts[recorded.context] !== recorded.server) {
    return [
      `El contexto «${recorded.context}» ya no apunta al clúster que creó \`infra-up\`.`,
      `Registrado: ${recorded.server}`,
      `Ahora:      ${kube.contexts[recorded.context] || '(sin servidor)'}`,
      'Si recreaste el clúster, ejecuta `infra-up` para registrarlo de nuevo. No toqué nada.',
    ].join('\n  ');
  }
  if (kube.current !== recorded.context) {
    return [
      `kubectl apunta a «${kube.current || '(ninguno)'}», no al clúster del laboratorio («${recorded.context}»).`,
      `Si quieres trabajar con el laboratorio: kubectl config use-context ${recorded.context}`,
      'No toqué nada.',
    ].join('\n  ');
  }
  return null;
}

/** Lo que anotó `infra-up`, o null si no hay registro válido. @returns {LabCluster | null} */
export function readLabCluster() {
  if (!existsSync(CLUSTER_FILE)) return null;
  const env = parseEnv(readFileSync(CLUSTER_FILE, 'utf8'));
  if (!env.LAB_KUBE_CONTEXT || !env.LAB_CLUSTER_SERVER) return null;
  return { context: env.LAB_KUBE_CONTEXT, server: env.LAB_CLUSTER_SERVER };
}

/** Lee el kubeconfig local (no contacta a ningún clúster). @returns {Kubeconfig} */
export function readKubeconfig() {
  const result = run('kubectl', ['config', 'view', '-o', 'json'], { capture: true, allowFail: true });
  if (result.status !== 0) throw new LabError(`No pude leer el kubeconfig (kubectl config view): ${(result.stderr || result.stdout).trim()}`);
  try {
    return parseKubeconfig(JSON.parse(result.stdout));
  } catch {
    throw new LabError('kubectl config view no devolvió JSON válido.');
  }
}

/**
 * El candado. Lanza si kubectl no apunta al clúster del laboratorio; si todo
 * coincide, fija el contexto para el resto de la ejecución.
 * @returns {LabCluster}
 */
export function requireLabContext() {
  const recorded = readLabCluster();
  const problem = contextProblem(recorded, recorded ? readKubeconfig() : { current: '', contexts: {} });
  if (problem || !recorded) throw new LabError(problem ?? 'Sin registro del clúster.');
  pinned = recorded.context;
  return recorded;
}

/**
 * Anota el clúster recién creado. Lo llama `infra-up` justo después de
 * `az aks get-credentials`, que deja activo el contexto del clúster.
 * @param {string} clusterName  nombre del clúster según Terraform
 * @returns {LabCluster}
 */
export function recordLabCluster(clusterName) {
  const kube = readKubeconfig();
  // Si kubectl no quedó en el contexto del clúster nuevo, no se registra nada:
  // anotar el contexto equivocado sería peor que no tener candado.
  if (kube.current !== clusterName) {
    throw new LabError(
      [
        `Después de obtener las credenciales esperaba el contexto «${clusterName}» y kubectl está en «${kube.current || '(ninguno)'}».`,
        'No registré el clúster, así que los comandos que lo tocan no van a correr.',
        'Revisa `kubectl config get-contexts`. Si el contexto del clúster tiene otro nombre, crea config/cluster.env a mano con LAB_KUBE_CONTEXT y LAB_CLUSTER_SERVER.',
      ].join('\n  '),
    );
  }
  const server = kube.contexts[kube.current];
  if (!server) throw new LabError(`El contexto «${kube.current}» no tiene servidor en el kubeconfig. No registré el clúster.`);
  writeFileSync(
    CLUSTER_FILE,
    [
      '# Lo escribe `infra-up` con el clúster que creó Terraform, y lo borra `infra-down`.',
      '# Es el candado de contexto: el CLI solo actúa sobre este clúster.',
      '# No lo edites para hacer pasar un comando.',
      `LAB_KUBE_CONTEXT=${kube.current}`,
      `LAB_CLUSTER_SERVER=${server}`,
      '',
    ].join('\n'),
  );
  return { context: kube.current, server };
}

/** Borra el registro. Lo llama `infra-down` cuando el clúster ya no existe. */
export function forgetLabCluster() {
  rmSync(CLUSTER_FILE, { force: true });
}
