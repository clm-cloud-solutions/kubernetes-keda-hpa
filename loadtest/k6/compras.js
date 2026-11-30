// compras.js — la prueba de carga del experimento (k6 2.x).
//
// Una iteración = una transacción de compra contra la tienda:
//   1. GET  /api/products   el cliente mira el catálogo   (store-front → product-service)
//   2. POST /api/orders     el cliente confirma la orden  (store-front → order-service → RabbitMQ)
//
// Modelo ABIERTO (ramping-arrival-rate): k6 inicia N transacciones por segundo
// sin importar cuánto tarde el sistema en responder. Es la clave para comparar
// con justicia: las dos estrategias reciben exactamente la misma demanda. En un
// modelo cerrado (VUs fijos), un sistema lento recibiría menos carga y saldría
// favorecido.
//
// Las variables llegan por entorno desde config/experimento.env (las inyecta
// el Job; ver loadtest/k6-job.yaml).

import http from 'k6/http';
import exec from 'k6/execution';
import { Counter, Trend } from 'k6/metrics';
import { buildPurchaseProfile, buildCalibrationProfile, phaseAt } from './perfil.js';

const TARGET = __ENV.TARGET_URL || 'http://store-front.tienda.svc.cluster.local';
const SLO_MS = Number(__ENV.SLO_LATENCY_MS || 500);
const TIMEOUT = __ENV.REQUEST_TIMEOUT || '5s';
const MODE = __ENV.LAB_MODE || 'compras'; // compras | calibracion

const profile = MODE === 'calibracion' ? buildCalibrationProfile(__ENV) : buildPurchaseProfile(__ENV);

// ── Métricas propias ────────────────────────────────────────────────────────
// Contadores exactos en vez de depender solo de percentiles: "cuántas órdenes
// se atendieron bien" se puede sumar y comparar por ventana de tiempo.
// En Prometheus aparecen como k6_<nombre>_total, con la etiqueta `phase`.
const tx = new Counter('tx'); //               órdenes intentadas
const txOk = new Counter('tx_ok'); //           respondieron 2xx
const txGood = new Counter('tx_good'); //       2xx y dentro del SLO de latencia
const txFailed = new Counter('tx_failed'); //   error HTTP, de red o timeout
const txDuration = new Trend('tx_duration', true); // latencia del POST (ms)
// Histograma acumulado propio (órdenes 2xx con latencia ≤ N ms)
const BUCKETS = [100, 250, 500, 1000, 2500];
const txLe = BUCKETS.map((ms) => new Counter(`tx_le_${ms}`));

export const options = {
  discardResponseBodies: true,
  scenarios: {
    compras: {
      executor: 'ramping-arrival-rate',
      startRate: profile.startRate,
      timeUnit: '1s',
      preAllocatedVUs: Number(__ENV.LOAD_PREALLOCATED_VUS || 400),
      maxVUs: Number(__ENV.LOAD_MAX_VUS || 3000),
      stages: profile.stages,
    },
  },
  // Informativos: marcan ✓/✗ en el resumen pero no abortan la prueba.
  // Un escenario que incumple el SLO es un resultado, no un fallo del test.
  thresholds: {
    tx_duration: [`p(95)<=${SLO_MS}`],
    http_req_failed: ['rate<=0.01'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const ORDER = JSON.stringify({
  customerId: '1234567890',
  items: [
    { productId: 1, quantity: 1, price: 9.99 },
    { productId: 3, quantity: 2, price: 14.99 },
  ],
});
const JSON_HEADERS = { 'Content-Type': 'application/json' };

export default function () {
  // La primera iteración deja en el log el instante exacto de inicio; el CLI
  // lo usa como t0 para alinear las series de Prometheus con las fases.
  if (exec.scenario.iterationInTest === 0) {
    console.log(`LAB_T0_MS=${exec.scenario.startTime}`);
  }

  const elapsed = (Date.now() - exec.scenario.startTime) / 1000;
  const phase = phaseAt(profile.phases, elapsed);

  http.get(`${TARGET}/api/products`, {
    timeout: TIMEOUT,
    tags: { name: 'GET /api/products', phase },
  });

  const res = http.post(`${TARGET}/api/orders`, ORDER, {
    headers: JSON_HEADERS,
    timeout: TIMEOUT,
    tags: { name: 'POST /api/orders', phase },
  });

  const tags = { phase };
  const ok = res.status >= 200 && res.status < 300;
  const ms = res.timings.duration;

  tx.add(1, tags);
  txDuration.add(ms, tags);
  if (ok) {
    txOk.add(1, tags);
    if (ms <= SLO_MS) txGood.add(1, tags);
    BUCKETS.forEach((limit, i) => {
      if (ms <= limit) txLe[i].add(1, tags);
    });
  } else {
    txFailed.add(1, tags);
  }
}
