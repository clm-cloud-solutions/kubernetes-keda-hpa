// @ts-check
// make platform / app / agent — todo lo que va dentro del clúster.
import { join } from 'node:path';
import { ROOT, int, loadConfig } from '../lib/env.mjs';
import { currentContext, ensureNamespace, helmInstall, kubeJsonOrNull, kubectl, waitFor, waitRollout } from '../lib/kube.mjs';
import { LabError, log, run } from '../lib/sh.mjs';

/** @param {string} relative */
const path = (relative) => join(ROOT, relative);

export async function platform() {
  const { lab } = loadConfig();
  log.step(`Plataforma en ${currentContext()}`);

  log.step(`1/4  Cilium ${lab.CILIUM_VERSION} + Hubble`);
  run('helm', ['repo', 'add', 'cilium', 'https://helm.cilium.io/', '--force-update']);
  run('helm', ['repo', 'update', 'cilium']);
  helmInstall({ release: 'cilium', chart: 'cilium/cilium', namespace: 'kube-system', version: lab.CILIUM_VERSION, values: path('platform/cilium-values.yaml'), timeout: '15m' });
  kubectl(['wait', '--for=condition=Ready', 'nodes', '--all', '--timeout=600s']);
  log.ok('Nodos Ready: el clúster ya tiene red');
  // Pods que hubieran arrancado antes que Cilium quedarían fuera de su control.
  await waitFor('CoreDNS y metrics-server en marcha', () => {
    const pods = kubeJsonOrNull(['-n', 'kube-system', 'get', 'pods', '-l', 'k8s-app in (kube-dns,metrics-server)']);
    const items = pods?.items ?? [];
    return items.length > 0 && items.every((/** @type {any} */ pod) => pod.status?.phase === 'Running');
  }, { timeoutSeconds: 600 });

  log.step('2/4  Prometheus + kube-state-metrics');
  ensureNamespace('monitoring');
  helmInstall({ release: 'kube-state-metrics', chart: lab.KSM_CHART, namespace: 'monitoring', version: lab.KSM_CHART_VERSION, values: path('platform/kube-state-metrics-values.yaml') });
  kubectl(['apply', '-f', path('platform/prometheus/prometheus.yaml')]);
  waitRollout('monitoring', 'deployment/prometheus', 300);

  log.step(`3/4  KEDA ${lab.KEDA_VERSION}`);
  if (kubeJsonOrNull(['-n', 'kube-system', 'get', 'deployment', 'keda-operator']) !== null) {
    log.warn('Este clúster ya trae el add-on de KEDA de AKS (keda_addon_enabled = true): no instalo el chart.');
    log.warn('La versión la decide AKS y Prometheus no raspará sus métricas internas (el job `keda` mira el namespace keda).');
  } else {
    run('helm', ['repo', 'add', 'kedacore', 'https://kedacore.github.io/charts', '--force-update']);
    run('helm', ['repo', 'update', 'kedacore']);
    helmInstall({ release: 'keda', chart: 'kedacore/keda', namespace: 'keda', version: lab.KEDA_VERSION, values: path('platform/keda-values.yaml') });
  }

  log.step('4/4  Namespace del generador de carga');
  ensureNamespace('loadtest');

  log.step('Listo');
  kubectl(['get', 'nodes', '-L', 'lab/pool']);
  log.info('Hubble UI:   kubectl -n kube-system port-forward svc/hubble-ui 12000:80   → http://localhost:12000');
  log.info('Prometheus:  kubectl -n monitoring port-forward svc/prometheus 9090:9090 → http://localhost:9090');
  log.info('Siguiente paso: make app');
}

export async function app() {
  const { exp } = loadConfig();
  log.step('Tienda (AKS Store Demo 2.2.0) en el namespace tienda');
  kubectl(['apply', '-k', path('app')]);
  for (const name of ['rabbitmq', 'mongodb']) waitRollout('tienda', `statefulset/${name}`, 600);
  // Réplicas iniciales de los dos servicios que luego se autoescalan.
  kubectl(['-n', 'tienda', 'scale', 'deployment/order-service', `--replicas=${int(exp, 'ORDER_MIN_REPLICAS')}`], { capture: true });
  kubectl(['-n', 'tienda', 'scale', 'deployment/makeline-service', `--replicas=${int(exp, 'MAKELINE_MIN_REPLICAS')}`], { capture: true });
  for (const name of ['order-service', 'makeline-service', 'product-service', 'store-front']) waitRollout('tienda', `deployment/${name}`, 600);
  kubectl(['-n', 'tienda', 'get', 'pods', '-o', 'wide']);
  log.ok('Tienda desplegada');
  log.info('Verla en el navegador: kubectl -n tienda port-forward svc/store-front 8080:80 → http://localhost:8080');
  log.info('Siguiente paso: make agent (KubeBolt) y luego make smoke');
}

export async function agent() {
  const { lab, kubebolt } = loadConfig();
  const token = (kubebolt.KUBEBOLT_INGEST_TOKEN ?? '').trim();
  if (token === '') {
    throw new LabError(
      'Falta el token de ingesta. Copia config/kubebolt.env.example a config/kubebolt.env y pega el token ' +
        '(KubeBolt Cloud → Clusters → Add cluster, o Administration → Agents & Ingest → Agent Tokens).',
    );
  }
  const namespace = lab.NS_KUBEBOLT;
  log.step(`Agente de KubeBolt ${lab.KUBEBOLT_AGENT_CHART_VERSION} → ${lab.KUBEBOLT_BACKEND_URL}`);
  ensureNamespace(namespace);
  // El Secret se aplica por stdin: el token no pasa por la línea de comandos.
  const secret = { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'kubebolt-agent-token', namespace }, type: 'Opaque', stringData: { token } };
  kubectl(['apply', '-f', '-'], { input: JSON.stringify(secret), capture: true });
  log.ok('Secret kubebolt-agent-token creado');
  helmInstall({
    release: 'kubebolt-agent',
    chart: lab.KUBEBOLT_AGENT_CHART,
    namespace,
    version: lab.KUBEBOLT_AGENT_CHART_VERSION,
    values: path('platform/kubebolt-agent-values.yaml'),
    set: {
      backendUrl: lab.KUBEBOLT_BACKEND_URL,
      'cluster.name': lab.KUBEBOLT_CLUSTER_NAME,
      'rbac.mode': (kubebolt.KUBEBOLT_RBAC_MODE ?? 'reader').trim() || 'reader',
    },
  });
  kubectl(['-n', namespace, 'get', 'pods', '-o', 'wide']);
  log.ok(`El clúster debería aparecer como "${lab.KUBEBOLT_CLUSTER_NAME}" en KubeBolt en un par de minutos.`);
  log.info('El panel Reliability y las aristas L7 del mapa aparecen cuando hay tráfico HTTP: corre make smoke.');
  log.info(`Si no llegan flujos: kubectl -n ${namespace} logs ds/kubebolt-agent | grep -i hubble`);
}
