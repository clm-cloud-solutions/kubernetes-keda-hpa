// @ts-check
// Pruebas de los diagramas de la documentación. No necesitan clúster:  make test
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildPurchaseProfile, targetRateAt } from '../../loadtest/k6/perfil.js';
import { buildDiagrams, estimateWidth, flow, loadProfile, signals } from '../docs/diagrams.mjs';
import { ROOT, parseEnv } from '../lib/env.mjs';

const EXP = parseEnv(readFileSync(join(ROOT, 'config/experimento.env'), 'utf8'));
const LAB = parseEnv(readFileSync(join(ROOT, 'config/lab.env'), 'utf8'));

/**
 * Comprobación mínima de XML bien formado: cada etiqueta que abre, cierra.
 * @param {string} xml
 */
function unbalancedTag(xml) {
  /** @type {string[]} */
  const stack = [];
  for (const match of xml.matchAll(/<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|[^>"])*?)(\/?)>/g)) {
    const [, closing, name, , selfClosing] = match;
    if (selfClosing) continue;
    if (!closing) stack.push(name);
    else if (stack.pop() !== name) return name;
  }
  return stack.length === 0 ? null : stack[stack.length - 1];
}

test('los cuatro diagramas se generan con la configuración del repositorio', () => {
  const files = buildDiagrams(LAB, EXP, buildPurchaseProfile(EXP), targetRateAt);
  assert.deepEqual(Object.keys(files).sort(), ['arquitectura.svg', 'flujo.svg', 'perfil-de-carga.svg', 'senales.svg']);
  for (const [name, content] of Object.entries(files)) {
    assert.ok(content.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'), `${name}: no empieza como SVG`);
    assert.equal(unbalancedTag(content), null, `${name}: etiqueta sin cerrar`);
    assert.match(content, /<title id=/, `${name}: falta <title>`);
    assert.match(content, /<desc id=/, `${name}: falta <desc>`);
    assert.match(content, /prefers-color-scheme: dark/, `${name}: falta el modo oscuro`);
    assert.doesNotMatch(content, /undefined|NaN|\[object/, `${name}: se coló un valor sin resolver`);
    // Texto con "&" o "<" sin escapar rompería el archivo en el navegador.
    assert.doesNotMatch(content.replace(/<style>[\s\S]*?<\/style>/, ''), /&(?!amp;|lt;|gt;|quot;)/, `${name}: "&" sin escapar`);
  }
});

test('los diagramas toman los números de la configuración, no valores fijos', () => {
  const exp = { ...EXP, RPS_PLATEAU: '300', RPS_SPIKE: '900', KEDA_ORDER_RPS_PER_POD: '75', ORDER_MAX_REPLICAS: '20', SETTLE_SECONDS: '120', T_COOLDOWN: '8m' };
  const profile = buildPurchaseProfile(exp);
  const files = buildDiagrams({ ...LAB, K8S_VERSION: '1.35' }, exp, profile, targetRateAt);

  assert.match(files['arquitectura.svg'], /Kubernetes 1\.35/);
  assert.match(files['arquitectura.svg'], /autoescala · 2 a 20/);
  // 900 órdenes/s ÷ 75 por pod = 12 réplicas
  assert.match(files['senales.svg'], /900 órdenes\/s ÷ 75 por pod = 12 réplicas/);
  assert.match(files['flujo.svg'], /120 s sin carga/);
  assert.match(files['flujo.svg'], /22 min 20 s/);
  assert.match(files['perfil-de-carga.svg'], />900 tx\/s</);
  assert.match(files['perfil-de-carga.svg'], />12 pods</);
  assert.match(files['perfil-de-carga.svg'], /salto de 3 veces/);
});

test('las réplicas fijas de store-front y product-service salen de app/, no del código', () => {
  const svg = buildDiagrams(LAB, EXP, buildPurchaseProfile(EXP), targetRateAt, { storeFront: 6, productService: 2 })['arquitectura.svg'];
  assert.match(svg, /6 réplicas fijas/);
  assert.doesNotMatch(svg, />3 réplicas fijas</);
});

test('el techo del HPA en el diagrama sale del objetivo de CPU', () => {
  assert.match(signals({ ...EXP, HPA_ORDER_CPU_TARGET: '60' }), /objetivo 60 %, pide como mucho ×1,67 por ciclo/);
  assert.match(signals({ ...EXP, HPA_ORDER_CPU_TARGET: '50' }), /objetivo 50 %, pide como mucho ×2 por ciclo/);
});

test('los pods ideales del perfil respetan el mínimo y el máximo de réplicas', () => {
  const exp = { ...EXP, RPS_SPIKE: '3000' };
  const svg = loadProfile(exp, buildPurchaseProfile(exp), targetRateAt);
  assert.match(svg, new RegExp(`>${EXP.ORDER_MAX_REPLICAS} pods<`));
  assert.match(svg, new RegExp(`>${EXP.ORDER_MIN_REPLICAS} pods<`));
});

test('con fases muy cortas el perfil abrevia u omite rótulos, pero se genera', () => {
  const exp = { ...EXP, T_WARMUP: '15s', T_RAMP: '40s', T_PLATEAU: '30s', T_COOLDOWN: '30m' };
  const svg = loadProfile(exp, buildPurchaseProfile(exp), targetRateAt);
  assert.equal(unbalancedTag(svg), null);
  assert.doesNotMatch(svg, />crecimiento previsible</);
  assert.match(svg, />reducción y drenaje de la cola</);
});

test('un texto que no cabe en su caja detiene la generación en los diagramas de cajas', () => {
  const exp = { ...EXP, SETTLE_SECONDS: '900000000000000000' };
  assert.throws(() => flow(exp, buildPurchaseProfile(exp)), /no cabe/);
  assert.ok(estimateWidth('makeline-service', 't') > estimateWidth('makeline-service', 's'));
});
