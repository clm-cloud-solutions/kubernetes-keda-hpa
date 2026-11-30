// @ts-check
// Pruebas del candado de contexto. No necesitan clúster ni kubectl:  make test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CLUSTER_COMMANDS, contextProblem, parseKubeconfig, pinnedContext, withContext } from '../lib/cluster.mjs';
import { ROOT } from '../lib/env.mjs';
import { currentContext, helmInstall, kubectl, withPortForward } from '../lib/kube.mjs';

const LAB = { context: 'aks-hpa-vs-keda', server: 'https://aks-hpa-vs-keda-abc123.hcp.spaincentral.azmk8s.io:443' };
const OTHER = 'https://produccion-xyz789.hcp.westeurope.azmk8s.io:443';

/** kubeconfig con el clúster del laboratorio y uno ajeno. */
const kubeconfig = (/** @type {string} */ current, labServer = LAB.server) =>
  parseKubeconfig({
    'current-context': current,
    clusters: [
      { name: 'aks-hpa-vs-keda', cluster: { server: labServer } },
      { name: 'produccion', cluster: { server: OTHER } },
    ],
    contexts: [
      { name: 'aks-hpa-vs-keda', context: { cluster: 'aks-hpa-vs-keda', user: 'u1' } },
      { name: 'produccion', context: { cluster: 'produccion', user: 'u2' } },
    ],
  });

test('parseKubeconfig resuelve el servidor de cada contexto', () => {
  const kube = kubeconfig('produccion');
  assert.equal(kube.current, 'produccion');
  assert.deepEqual(kube.contexts, { 'aks-hpa-vs-keda': LAB.server, produccion: OTHER });
});

test('parseKubeconfig tolera un kubeconfig vacío (kubectl devuelve null en las listas)', () => {
  assert.deepEqual(parseKubeconfig({ clusters: null, contexts: null, 'current-context': '' }), { current: '', contexts: {} });
  assert.deepEqual(parseKubeconfig({}), { current: '', contexts: {} });
});

test('el candado deja pasar solo cuando contexto y servidor coinciden con lo registrado', () => {
  assert.equal(contextProblem(LAB, kubeconfig('aks-hpa-vs-keda')), null);
});

test('sin registro del clúster no se toca nada, y el mensaje dice cómo crearlo', () => {
  const problem = contextProblem(null, kubeconfig('aks-hpa-vs-keda'));
  assert.match(problem ?? '', /falta config\/cluster\.env/);
  assert.match(problem ?? '', /infra-up/);
});

test('kubectl apuntando a otro clúster detiene el comando y nombra los dos contextos', () => {
  const problem = contextProblem(LAB, kubeconfig('produccion'));
  assert.match(problem ?? '', /kubectl apunta a «produccion»/);
  assert.match(problem ?? '', /kubectl config use-context aks-hpa-vs-keda/);
  assert.match(contextProblem(LAB, kubeconfig('')) ?? '', /\(ninguno\)/);
});

test('un contexto con el mismo nombre pero otro servidor no pasa', () => {
  const problem = contextProblem(LAB, kubeconfig('aks-hpa-vs-keda', OTHER));
  assert.match(problem ?? '', /ya no apunta al clúster que creó/);
  assert.ok(problem?.includes(LAB.server) && problem.includes(OTHER));
});

test('si el contexto registrado ya no está en el kubeconfig, no pasa', () => {
  const kube = parseKubeconfig({ 'current-context': 'produccion', clusters: [{ name: 'produccion', cluster: { server: OTHER } }], contexts: [{ name: 'produccion', context: { cluster: 'produccion' } }] });
  assert.match(contextProblem(LAB, kube) ?? '', /no está en tu kubeconfig/);
});

test('withContext fija el contexto delante de los argumentos de kubectl', () => {
  assert.deepEqual(withContext(['-n', 'tienda', 'get', 'pods'], 'aks-hpa-vs-keda'), ['--context=aks-hpa-vs-keda', '-n', 'tienda', 'get', 'pods']);
  assert.deepEqual(withContext(['get', 'nodes'], null), ['get', 'nodes']);
});

test('sin pasar por el candado, kubectl, helm y port-forward se niegan a ejecutar', async () => {
  assert.equal(pinnedContext(), null);
  assert.throws(() => kubectl(['get', 'nodes']), /candado de contexto/);
  assert.throws(() => currentContext(), /candado de contexto/);
  assert.throws(() => helmInstall({ release: 'x', chart: 'y', namespace: 'z' }), /candado de contexto/);
  await assert.rejects(() => withPortForward('monitoring', 'prometheus', 9090, async () => 1), /candado de contexto/);
});

test('cada comando del CLI está clasificado: toca el clúster o no', () => {
  const source = readFileSync(join(ROOT, 'scripts/lab.mjs'), 'utf8');
  const commands = [...source.matchAll(/case '([a-z-]+)':/g)].map((match) => match[1]).filter((name) => !name.startsWith('--'));
  const local = new Set(['preflight', 'infra-up', 'infra-down', 'report', 'render', 'diagrams', 'help']);
  for (const name of commands) {
    assert.ok(CLUSTER_COMMANDS.has(name) !== local.has(name), `"${name}" tiene que estar en CLUSTER_COMMANDS o en la lista de comandos locales de esta prueba (y solo en una)`);
  }
  for (const name of CLUSTER_COMMANDS) assert.ok(commands.includes(name), `CLUSTER_COMMANDS nombra "${name}", que no es un comando`);
});

test('el candado no se puede saltar con una variable de entorno, y su archivo no se versiona', () => {
  assert.doesNotMatch(readFileSync(join(ROOT, 'scripts/lib/cluster.mjs'), 'utf8'), /process\.env/);
  assert.match(readFileSync(join(ROOT, '.gitignore'), 'utf8'), /^config\/cluster\.env$/m);
});
