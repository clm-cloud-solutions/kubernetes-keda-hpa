// @ts-check
// Catálogo de consultas PromQL del laboratorio.
//
// Un solo lugar para todo lo que se lee de Prometheus: lo que se exporta al
// terminar cada corrida, lo que usa el análisis y lo que revisa `make check`.
// Si una métrica cambia de nombre (otra versión de Cilium, de k6, de RabbitMQ),
// se corrige aquí y `make check` dice enseguida cuál quedó vacía.

const NS = 'tienda';
const W = '20s'; // ventana de rate() para series con scrape de 5 s
const WC = '40s'; // ventana para cAdvisor (scrape de 10 s)
// Los contadores de k6 llegan por escritura remota, una serie por combinación de
// etiquetas (una por fase). La serie de una fase deja de actualizarse cuando la
// fase termina y Prometheus la da por vencida a los 5 min: un `sum(...)` simple
// la pierde y el acumulado BAJA (en la primera corrida en AKS el total final dio
// 45.781, solo el descenso, contra 585.647 del resumen de k6). Cada serie se
// toma por su máximo en la última hora (dura más que cualquier corrida), que en
// un contador es su último valor aunque ya no se actualice.
const KEEP = '1h';
/** @param {string} metric @param {string} sel */
const counter = (metric, sel) => `max_over_time(${metric}{${sel}}[${KEEP}])`;

// En la métrica `http` (v1) de Hubble, los contadores de RESPUESTA y el
// histograma de duración llevan origen y destino invertidos respecto a la
// petición: quien responde figura como `source`. Así lo dice la documentación
// de Cilium 1.20 y así se vio en AKS. Aun así, estas consultas aceptan las dos
// orientaciones: si una versión futura lo cambia, el dato no desaparece.
//
// Para order-service no se exige el workload del otro extremo. En la primera
// ejecución real (smoke del 30-nov-2026) Hubble lo etiquetó solo en 658 de
// 1.924 POST (los de un store-front en el mismo nodo); el resto llegaba con el
// namespace pero sin `*_workload`. Exigir store-front descartaba dos tercios del
// tráfico. Se mide en el proxy del propio order-service (reporter="server"),
// que solo recibe POST de store-front.
const ORDER_SELF = [
  `source_namespace="${NS}",source_workload="order-service",reporter="server"`,
  `destination_namespace="${NS}",destination_workload="order-service",reporter="server"`,
];
const FRONT_PAIR = [
  `source_namespace="${NS}",source_workload="store-front",destination_namespace="loadtest"`,
  `destination_namespace="${NS}",destination_workload="store-front",source_namespace="loadtest"`,
];

/**
 * rate() de una métrica entre dos extremos, en cualquiera de las dos orientaciones.
 * @param {string} metric
 * @param {string[]} pair
 * @param {string} [extra]
 */
function between(metric, pair, extra = '') {
  const tail = extra ? `,${extra}` : '';
  return `(rate(${metric}{${pair[0]}${tail}}[${W}]) or rate(${metric}{${pair[1]}${tail}}[${W}]))`;
}

/** Workloads cuyo consumo se registra. */
export const WORKLOADS = ['order-service', 'makeline-service', 'store-front', 'product-service', 'rabbitmq', 'mongodb'];
const CONTAINERS = WORKLOADS.join('|');

// Contenedores que existen y corren según kube-state-metrics. cAdvisor sigue
// publicando unos minutos las series de los contenedores que ya terminaron: en
// la primera calibración en AKS (30-nov-2026), tras reiniciar la tienda, contó
// 4 pods de order-service y 2 de makeline-service durante 3,5 min cuando había
// 2 y 1, y su memoria sumaba la de los pods muertos. Eso partía por la mitad
// los valores por pod. Contar y sumar solo lo que KSM ve en ejecución lo evita.
const RUNNING = `(kube_pod_container_status_running{namespace="${NS}",container=~"${CONTAINERS}"} == 1)`;

/**
 * @typedef {object} QueryDef
 * @property {string} query
 * @property {string} help
 * @property {'hubble' | 'k8s' | 'recursos' | 'cola' | 'k6' | 'keda'} group
 * @property {boolean} [optional]  puede estar vacía sin que sea un problema
 * @property {boolean} [needsLoad] solo tiene datos mientras hay carga
 */

/**
 * @param {string} runId
 * @returns {Record<string, QueryDef>}
 */
export function buildQueries(runId) {
  const k6 = `run_id="${runId}"`;
  return {
    // ── Hubble (señal de demanda y vista del lado servidor) ──────────────────
    order_arrivals: {
      group: 'hubble',
      needsLoad: true,
      help: 'Órdenes/s que LLEGAN a order-service (la señal de KEDA)',
      query: `sum(rate(hubble_http_requests_total{destination_namespace="${NS}",destination_workload="order-service",method="POST"}[${W}]))`,
    },
    order_responses_by_status: {
      group: 'hubble',
      needsLoad: true,
      help: 'Respuestas/s de order-service por código HTTP',
      query: `sum by (status) (${between('hubble_http_responses_total', ORDER_SELF, 'method="POST"')})`,
    },
    order_server_p95: {
      group: 'hubble',
      needsLoad: true,
      help: 'p95 de latencia medido en el proxy de order-service (s)',
      query: `histogram_quantile(0.95, sum by (le) (${between('hubble_http_request_duration_seconds_bucket', ORDER_SELF, 'method="POST"')}))`,
    },
    front_arrivals: {
      group: 'hubble',
      needsLoad: true,
      help: 'Peticiones/s que llegan a store-front',
      query: `sum(rate(hubble_http_requests_total{destination_namespace="${NS}",destination_workload="store-front"}[${W}]))`,
    },
    front_server_p95: {
      group: 'hubble',
      needsLoad: true,
      help: 'p95 de latencia medido en el proxy de store-front (s)',
      query: `histogram_quantile(0.95, sum by (le) (${between('hubble_http_request_duration_seconds_bucket', FRONT_PAIR)}))`,
    },
    // Solo cuentan las pérdidas antes de que Hubble procese el evento: esas sí
    // faltan en las métricas. Las de hubble_ring_buffer son flujos que un
    // consumidor de la API (hubble-relay, el agente de KubeBolt, hubble observe)
    // no alcanzó a leer: no tocan a las métricas. En AKS la ráfaga perdió hasta
    // 23.000/s ahí mientras las llegadas medidas coincidían con k6 al 100,0 %.
    hubble_lost_events: {
      group: 'hubble',
      optional: true,
      help: 'Eventos/s que Hubble perdió antes de procesarlos (si no es ~0, las métricas L7 subestiman)',
      query: `sum(rate(hubble_lost_events_total{source!="hubble_ring_buffer"}[1m]))`,
    },
    hubble_ring_buffer_lost: {
      group: 'hubble',
      optional: true,
      help: 'Flujos/s que los consumidores de Hubble no alcanzaron a leer (KubeBolt, relay); no afecta a las métricas',
      query: `sum(rate(hubble_lost_events_total{source="hubble_ring_buffer"}[1m]))`,
    },

    // ── Kubernetes (réplicas y HPA) ──────────────────────────────────────────
    replicas_ready: {
      group: 'k8s',
      help: 'Réplicas listas por Deployment',
      query: `kube_deployment_status_replicas_ready{namespace="${NS}",deployment=~"order-service|makeline-service"}`,
    },
    replicas_spec: {
      group: 'k8s',
      help: 'Réplicas pedidas por Deployment (spec.replicas)',
      query: `kube_deployment_spec_replicas{namespace="${NS}",deployment=~"order-service|makeline-service"}`,
    },
    hpa_desired: {
      group: 'k8s',
      optional: true,
      help: 'Réplicas deseadas por cada HPA (el nativo o el que crea KEDA)',
      query: `kube_horizontalpodautoscaler_status_desired_replicas{namespace="${NS}"}`,
    },

    pod_created: {
      group: 'k8s',
      optional: true,
      help: 'Instante de creación de cada pod autoescalado (epoch)',
      query: `kube_pod_created{namespace="${NS}",pod=~"(order|makeline)-service-.*"}`,
    },
    pod_ready_time: {
      group: 'k8s',
      optional: true,
      help: 'Instante en que cada pod autoescalado quedó Ready (epoch)',
      query: `kube_pod_status_ready_time{namespace="${NS}",pod=~"(order|makeline)-service-.*"}`,
    },

    // ── Recursos por contenedor (cAdvisor) ───────────────────────────────────
    cpu_cores: {
      group: 'recursos',
      help: 'CPU usada por workload (núcleos, suma de sus pods)',
      query: `sum by (container) (rate(container_cpu_usage_seconds_total{namespace="${NS}",container=~"${CONTAINERS}"}[${WC}]))`,
    },
    memory_bytes: {
      group: 'recursos',
      help: 'Memoria (working set) por workload, suma de sus pods en ejecución',
      query: `sum by (container) (container_memory_working_set_bytes{namespace="${NS}",container=~"${CONTAINERS}"} * on (namespace, pod, container) group_left () ${RUNNING})`,
    },
    pods_running: {
      group: 'recursos',
      help: 'Pods con contenedor en ejecución por workload (para promediar por pod)',
      query: `count by (container) ${RUNNING}`,
    },
    cpu_throttled_ratio: {
      group: 'recursos',
      optional: true,
      help: 'Fracción de periodos CFS con throttling por workload',
      query: `sum by (container) (rate(container_cpu_cfs_throttled_periods_total{namespace="${NS}",container=~"order-service|makeline-service"}[${WC}])) / sum by (container) (rate(container_cpu_cfs_periods_total{namespace="${NS}",container=~"order-service|makeline-service"}[${WC}]))`,
    },
    cpu_request_cores: {
      group: 'recursos',
      help: 'Request de CPU por contenedor (núcleos)',
      query: `max by (container) (kube_pod_container_resource_requests{namespace="${NS}",resource="cpu",container=~"${CONTAINERS}"})`,
    },
    cpu_limit_cores: {
      group: 'recursos',
      optional: true,
      help: 'Límite de CPU por contenedor (núcleos)',
      query: `max by (container) (kube_pod_container_resource_limits{namespace="${NS}",resource="cpu",container=~"${CONTAINERS}"})`,
    },
    memory_request_bytes: {
      group: 'recursos',
      help: 'Request de memoria por contenedor (bytes)',
      query: `max by (container) (kube_pod_container_resource_requests{namespace="${NS}",resource="memory",container=~"${CONTAINERS}"})`,
    },
    memory_limit_bytes: {
      group: 'recursos',
      optional: true,
      help: 'Límite de memoria por contenedor (bytes)',
      query: `max by (container) (kube_pod_container_resource_limits{namespace="${NS}",resource="memory",container=~"${CONTAINERS}"})`,
    },

    // ── Cola ─────────────────────────────────────────────────────────────────
    queue_ready: {
      group: 'cola',
      help: 'Mensajes esperando en la cola orders',
      query: `sum(rabbitmq_queue_messages_ready{queue="orders"})`,
    },
    queue_unacked: {
      group: 'cola',
      optional: true,
      help: 'Mensajes entregados y aún sin confirmar',
      query: `sum(rabbitmq_queue_messages_unacked{queue="orders"})`,
    },

    // ── k6 (lado cliente; etiqueta run_id) ───────────────────────────────────
    k6_tx_rate: { group: 'k6', needsLoad: true, help: 'Transacciones/s iniciadas por k6', query: `sum(rate(k6_tx_total{${k6}}[${W}]))` },
    k6_tx_good_rate: { group: 'k6', needsLoad: true, help: 'Transacciones/s buenas (2xx dentro del SLO)', query: `sum(rate(k6_tx_good_total{${k6}}[${W}]))` },
    k6_tx_failed_rate: { group: 'k6', needsLoad: true, optional: true, help: 'Transacciones/s fallidas', query: `sum(rate(k6_tx_failed_total{${k6}}[${W}]))` },
    k6_tx_cum: { group: 'k6', needsLoad: true, help: 'Transacciones acumuladas', query: `sum(${counter('k6_tx_total', k6)})` },
    k6_tx_ok_cum: { group: 'k6', needsLoad: true, help: 'Transacciones 2xx acumuladas', query: `sum(${counter('k6_tx_ok_total', k6)})` },
    k6_tx_good_cum: { group: 'k6', needsLoad: true, help: 'Transacciones buenas acumuladas', query: `sum(${counter('k6_tx_good_total', k6)})` },
    k6_tx_failed_cum: { group: 'k6', needsLoad: true, optional: true, help: 'Transacciones fallidas acumuladas', query: `sum(${counter('k6_tx_failed_total', k6)})` },
    k6_tx_by_phase: { group: 'k6', needsLoad: true, help: 'Transacciones acumuladas por fase', query: `sum by (phase) (${counter('k6_tx_total', k6)})` },
    k6_tx_ok_by_phase: { group: 'k6', needsLoad: true, help: 'Transacciones 2xx por fase', query: `sum by (phase) (${counter('k6_tx_ok_total', k6)})` },
    k6_tx_good_by_phase: { group: 'k6', needsLoad: true, help: 'Transacciones buenas por fase', query: `sum by (phase) (${counter('k6_tx_good_total', k6)})` },
    k6_tx_failed_by_phase: { group: 'k6', needsLoad: true, optional: true, help: 'Transacciones fallidas por fase', query: `sum by (phase) (${counter('k6_tx_failed_total', k6)})` },
    // Los Trend de tiempo llegan en SEGUNDOS (k6 divide los ms entre 1000 al exportar).
    k6_tx_p50_by_phase: { group: 'k6', needsLoad: true, help: 'p50 de latencia por fase (s)', query: `max by (phase) (k6_tx_duration_p50{${k6}})` },
    k6_tx_p95_by_phase: { group: 'k6', needsLoad: true, help: 'p95 de latencia por fase (s)', query: `max by (phase) (k6_tx_duration_p95{${k6}})` },
    k6_tx_p99_by_phase: { group: 'k6', needsLoad: true, help: 'p99 de latencia por fase (s)', query: `max by (phase) (k6_tx_duration_p99{${k6}})` },
    k6_dropped_cum: { group: 'k6', optional: true, help: 'Iteraciones que k6 no pudo iniciar (le faltaron VUs)', query: `sum(${counter('k6_dropped_iterations_total', k6)})` },
    k6_vus: { group: 'k6', needsLoad: true, optional: true, help: 'VUs activos en k6', query: `max(k6_vus{${k6}})` },

    // ── KEDA (qué valor veía cada scaler) ────────────────────────────────────
    keda_metric_value: {
      group: 'keda',
      optional: true,
      help: 'Valor de cada disparador según KEDA',
      query: `max by (scaledObject, scaler, metric) (keda_scaler_metrics_value{namespace="${NS}"})`,
    },
    keda_scaler_errors: {
      group: 'keda',
      optional: true,
      help: 'Errores/s de los scalers de KEDA',
      query: `sum(rate(keda_scaler_detail_errors_total[1m]))`,
    },
  };
}
