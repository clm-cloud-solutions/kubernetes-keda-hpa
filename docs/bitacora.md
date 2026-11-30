# Bitácora del laboratorio HPA vs KEDA

Registro de cada paso relevante: qué se ejecutó, qué corridas valen para comparar, qué falló y cómo se arregló. Es la fuente para saber qué datos cuentan y la materia prima del artículo.

| Fecha y hora | Comando | Corrida | ¿Vale para comparar? | Resultado |
|---|---|---|---|---|
| 2026-11-27 20:33 CET | `preflight` | — | — | OK |
| 2026-11-30 13:10 CET | `infra-up --yes` | — | — | FALLÓ: `AllocationFailed` (sin capacidad de D4as_v5 en spaincentral) |
| 2026-11-30 13:12 CET | `az aks delete` (clúster fallido) + `infra-up --yes` con D4s_v5 | — | — | OK (13:25) |
| 2026-11-30 13:26 CET | `platform` | — | — | OK |
| 2026-11-30 13:28 CET | `app` | — | — | OK |
| 2026-11-30 13:28 CET | `agent` | — | — | OK |
| 2026-11-30 13:28 CET | `smoke` | smoke-20261130-122838 | — (validación) | OK: «La cadena de medición funciona de punta a punta» |
| 2026-11-30 13:34 CET | `calibrate` | cal-20261130-123307 | **NO** (inválida) | Terminó, pero valores por pod a la mitad en escalones 1–4 |
| 2026-11-30 13:46 CET | `calibrate` (repetición) | cal-20261130-124613 | sí (base de decisiones) | OK; order-service sin llegar al 60 % de CPU |
| 2026-11-30 14:03 CET | `calibrate` (escalones hasta 440 tx/s) | cal-20261130-130326 | sí (valores adoptados) | OK |
| 2026-11-30 14:20 CET | `run hpa` (par 1, 1.ª) | hpa-20261130-131912 | **NO** (excluida) | k6 y store-front saturados en la ráfaga; 99.596 iteraciones descartadas |
| 2026-11-30 14:48 CET | `infra-up --yes` (loadgen → D8s_v5) | — | — | FALLÓ: falta `temporary_name_for_rotation` |
| 2026-11-30 14:55 CET | `infra-up --yes` (reintento) | — | — | OK (15:01) |
| 2026-11-30 15:02 CET | `app` (store-front ×6) | — | — | OK |
| 2026-11-30 15:03 CET | `smoke` | smoke-20261130-140130 | — (validación) | OK; totales k6 = resumen de k6 (1.924) |
| 2026-11-30 15:06 CET | `run hpa` (serie, corrida 1, par 1) | hpa-20261130-140536 | **NO** (excluida) | Techo de la tienda ~1.000–1.100 órdenes/s; 37.560 iteraciones descartadas |
| 2026-11-30 15:35 CET | `run hpa` (serie 2, corrida 1, par 1) | hpa-20261130-143451 | sí | 530.231 tx, 95,58 % buenas, 0 descartadas |
| 2026-11-30 16:01 CET | `run keda` (serie 2, corrida 2, par 1) | keda-20261130-150032 | sí | 530.237 tx, 86,22 % buenas, 0 descartadas |
| 2026-11-30 16:25 CET | `run keda` (serie 2, corrida 3, par 2) | keda-20261130-152428 | sí | 530.236 tx, 83,92 % buenas, 0 descartadas |
| 2026-11-30 16:49 CET | `run hpa` (serie 2, corrida 4, par 2) | hpa-20261130-154821 | sí | 530.236 tx, 89,45 % buenas, 0 descartadas |
| 2026-11-30 17:14 CET | `run hpa` (serie 2, corrida 5, par 3) | hpa-20261130-161328 | sí | 530.237 tx, 89,58 % buenas, 0 descartadas |
| 2026-11-30 17:39 CET | `run keda` (serie 2, corrida 6, par 3) | keda-20261130-163835 | sí (con aviso) | 529.977 tx, 83,42 % buenas, 259 descartadas (0,05 %) |
| 2026-11-30 18:04 CET | `report` ×3 y `report serie` | serie-20261130-170448 | — | 3 pares válidos |

## 2026-11-27

### 20:33 · `preflight` · OK

- Herramientas: node 22.16.0, az 2.88.0, terraform 1.13.5, kubectl 1.37.1 (cliente), helm 3.18.6.
- Azure: sesión activa, `Microsoft.ContainerService` registrado.
- Región `spaincentral`, 6 × `Standard_D4as_v5` (system 2, app 3, loadgen 1) = 24 vCPU. Cuota libre: 65/65 regional y 65/65 en la familia DASv5.
- Observación: en `spaincentral` la suscripción tiene la **zona 1 bloqueada** (`NotAvailableForSubscription`) para D4as_v5, D4s_v5, D4ads_v5 y D4ds_v5. No afecta porque el Terraform no fija zonas; si algún día se agregan, usar solo 2 y 3.
- `config/experimento.env` con los valores previos a la calibración: perfil de 20 min, 40 → 240 → 600 tx/s; HPA por `cpu` en order-service y makeline-service.
- `config/kubebolt.env` y `infra/terraform/terraform.tfvars` existen y siguen ignorados por git.
- `npm test`: 42/42.
- Sin `Makefile` en la carpeta: se usa `node scripts/lab.mjs`.

## 2026-11-30

### 13:10 · `infra-up --yes` · FALLÓ

- Plan revisado y aprobado por Leafar: 4 recursos nuevos (`rg-hpa-vs-keda`, `aks-hpa-vs-keda`, pools `app` y `loadgen`), nada cambiado ni destruido.
- Proveedor `hashicorp/azurerm` 5.15.0 (el código se escribió contra 5.14; `~> 5.14` lo admite). Plan sin errores ni avisos.
- API server limitado a la IP pública del equipo de Leafar (`authorized_ip_ranges`, /32), a pedido suyo.
- Contexto previo de kubectl: otro clúster de Leafar. `infra-up` lo cambia a `aks-hpa-vs-keda`.
- **Fallo:** el grupo de recursos se creó, pero el clúster terminó en `Failed` a los 2 min 30 s: `AllocationFailed` en el VMSS del pool `system`. Mensaje de Azure: *"We do not have sufficient capacity for the requested VM size in this region"*, con la sugerencia de usar `Standard_D4s_v5` o `Standard_D4ds_v5`.
- `preflight` no podía anticiparlo: revisa restricciones y cuota de la suscripción, no la capacidad física de la región en ese momento.
- Estado tras el fallo: el estado de Terraform solo tiene `azurerm_resource_group.lab`. El clúster `aks-hpa-vs-keda` existe en Azure en `Failed` pero fuera del estado: hay que borrarlo antes de reintentar.
- Arreglo propuesto: los tres pools a `Standard_D4s_v5` (familia DSv5, Intel, misma forma de 4 vCPU y 16 GiB; cuota libre 65/65). Plan nuevo: 3 recursos a crear.
- Al consultar después del fallo, el contexto de kubectl era otro distinto del anterior: lo cambió alguien fuera de este flujo.

### 13:12 · `az aks delete` + `infra-up --yes` (D4s_v5) · OK

- Aprobado por Leafar: borrar el clúster fallido y relanzar con los tres pools en `Standard_D4s_v5`.
- `az aks delete`: 13:12 → 13:17. `infra-up`: 13:17 → 13:25 (clúster 4 min 57 s; pools `app` y `loadgen` ≈ 2 min 30 s en paralelo). `Apply complete! Resources: 3 added`.
- 6 nodos `Standard_D4s_v5` en Kubernetes **v1.36.5** (system 2, app 3, loadgen 1), NotReady como se espera sin CNI.
- `config/cluster.env` registrado: contexto `aks-hpa-vs-keda`. kubectl quedó apuntando a ese contexto.
- Mientras tanto: informe de serie (`report serie`, v1.3.0) para ver si la conclusión se sostiene entre pares. Commits `74d84fc` y `b7902bb`.

### 13:26 · `platform` · OK

- Cilium 1.20.5 + Hubble, Prometheus, kube-state-metrics y KEDA 2.21.1 instalados; los 6 nodos pasaron a Ready.
- Todos los pods de `kube-system` (cilium ×6, hubble-relay, hubble-ui), `monitoring` y `keda` en Running.
- Aviso de Helm esperado: `TLS is not enabled for the Hubble Relay server`. El agente de KubeBolt se conecta al relay en texto plano por el puerto 80 (diseño del laboratorio).

### 13:28 · `app` · OK

- Tienda en Running en el pool `app`: order-service ×2, makeline-service ×1, product-service ×2, store-front ×3, mongodb-0, rabbitmq-0. Política `http-visibility` (CiliumNetworkPolicy) creada.

### 13:28 · `agent` · OK

- Agente de KubeBolt 1.4.10 en los 6 nodos (DaemonSet). Logs: `channel registered` con el backend, `hubble: connected` al relay (`hubble-relay v1.20.5`) y `streaming flows`.

### 13:28 · `smoke` · OK · `smoke-20261130-122838`

- 1.924 transacciones, 100 % buenas, cola máxima 0. Sin autoscaler (réplicas fijas), como corresponde al smoke.
- Todas las series obligatorias llegaron. Vacías y opcionales, esperadas en esta prueba: `hpa_desired` y `keda_*` (no hay autoscaler), `k6_tx_failed_*` y `k6_dropped_cum` (no hubo fallos ni iteraciones descartadas).
- Coherencia k6 ↔ Hubble: `k6_tx_rate` máx. 29,98 tx/s y `order_arrivals` máx. 29,93 órdenes/s. `hubble_lost_events` = 0.
- **Discrepancia a investigar:** `order_responses_by_status` máx. 10,6 resp/s (solo `status=201`) frente a 29,9 llegadas/s, una relación ≈ 1:2,8 sostenida. Esa misma selección alimenta `order_server_p95` (gráfico de latencia del informe). No la usan `calibrate` ni los indicadores principales.

- **Causa confirmada (consulta a Prometheus):** de los 1.924 POST, Hubble etiquetó el workload del par (`store-front`) solo en 658; los demás traían `destination_namespace="tienda"` pero no `destination_workload`. Encaja con que solo se etiquete el store-front del mismo nodo (1 de 3), pero eso es una inferencia, no está verificado. La consulta exigía el par.
- **Arreglo (v1.3.1, commit `ec31e02`):** medir en el proxy de order-service (`source_workload="order-service",reporter="server"`, POST). Con eso, respuestas = 1.924 = llegadas = transacciones de k6. Prueba nueva; `npm test` 53/53. La señal de KEDA no estaba afectada (no filtra por el origen). Es código de `scripts/`, no de lo congelado por la regla 3, y todavía no hay corridas de comparación.

### 13:34 · `calibrate` · INVÁLIDA · `cal-20261130-123307`

- Terminó sin errores y sugirió: `KEDA_ORDER_RPS_PER_POD=155`, `RPS 103 → 620 → 1550`, `KEDA_MAKELINE_RATE_PER_POD=47`, CPU para los dos HPA. **No se usa.**
- **Fallo:** en los escalones 1 a 4, «órdenes/s por pod» daba la mitad de lo esperado (40 tx/s con 2 pods → 8,9 por pod en vez de ~20). `pods_running` contó 4 pods de order-service y 2 de makeline-service hasta t≈200 s, con `replicas_ready` en 2 y 1. Consulta a Prometheus en t0+120 s: cAdvisor 4 y 2 series; `kube_pod_container_status_running` 2 y 1. La memoria sumaba también la de los pods muertos (239 Mi frente a 128 Mi).
- **Causa:** `calibrate` reinicia la tienda y cAdvisor sigue publicando ~3,5 min las series de los contenedores terminados. La CPU no se vio afectada (tasa 0 en los muertos), pero al dividir por el doble de pods salían a la mitad la CPU y las órdenes por pod. El codo de makeline-service (59 msg/s por pod) y su punto de operación (47) estaban subestimados en torno a la mitad; el de order-service, menos (lo dominan los escalones 5 a 7, que ya estaban bien).
- **Arreglo (v1.3.1, commit `c03e4ad`):** contar pods y sumar memoria solo de contenedores con `kube_pod_container_status_running == 1`. Verificado contra Prometheus en el mismo instante: 2 pods y 127,8 Mi. Prueba nueva; `npm test` 54/54. También afectaba a las corridas (CPU por pod al inicio y al bajar réplicas), que aún no habían empezado.
- Otras observaciones que siguen valiendo: order-service no saturó ni a 140 órdenes/s por pod (CPU 51 %, p95 17 ms). makeline-service, con 1 pod y límite de 50m, satura cerca de 140 msg/s con la CPU al 95 %, y desde el escalón 4 la cola crece.

### 13:46 · `calibrate` (repetición) · OK · `cal-20261130-124613`

- Con el arreglo de `pods_running`, los valores por pod cuadran (40 tx/s con 2 pods → 18,5 órdenes/s por pod). Arreglo validado de punta a punta.
- order-service: CPU 30m → 110m (15 % → 55 % del request) entre 18,5 y 139 órdenes/s por pod; p95 17–26 ms; no saturó. **La CPU se aplana arriba:** 99m, 105m, 110m en 99, 119 y 139 órdenes/s por pod. El punto de operación sugerido (141) sale de extrapolar la recta hasta el 60 % del HPA, que no se midió.
- makeline-service: codo en 118,5 msg/s por pod (CPU 88 %); satura en ~120–135 msg/s con 1 pod. Punto de operación 79 msg/s por pod (medido: 78,5 a 64 % de CPU).
- Memoria: no sigue a la carga en ninguno de los dos (R² 0,28 y 0,71; se mueve 2–3 puntos). HPA por CPU en los dos.
- Sugerido: `KEDA_ORDER_RPS_PER_POD=141`, `RPS 94 → 564 → 1410`, `KEDA_MAKELINE_RATE_PER_POD=78`, `KEDA_MAKELINE_QUEUE_PER_POD=390`. Aviso: la ráfaga pide 19 pods de makeline-service y el máximo era 10.

**Decisiones de Leafar (14:00):**

- Recalibrar con escalones hasta 440 tx/s (220 órdenes/s por pod) para medir dónde llega order-service al 60 % de CPU, en vez de extrapolar. `CAL_STEPS_RPS=40,…,440`.
- `MAKELINE_MAX_REPLICAS` 10 → 20 (suma 0,5 vCPU de requests; el pool `app` tiene 11,6 vCPU asignables y 3,7 pedidos).
- `LOAD_MAX_VUS` 3000 → 8000: con ~1.400 tx/s y timeout de 5 s, k6 podría necesitar ~7.000 VUs. Para que entren, el límite de memoria del Job de k6 pasa de 6 Gi a 10 Gi (nodo `loadgen`: ~11,5 GiB asignables, 264 Mi pedidos).
- Al terminar, adoptar los valores sugeridos y presentarlos en un artefacto.

### 14:03 · `calibrate` (escalones hasta 440 tx/s) · OK · `cal-20261130-130326`

- order-service, 2 pods, 11 escalones: CPU 12 % → 78 % del request entre 18 y 218,6 órdenes/s por pod; p95 17–27 ms; 100 % buenas; no saturó. **El 60 % se midió:** escalón 8, 158,6 órdenes/s por pod con 59 % de CPU. Ajuste lineal R² = 1,00 → punto de operación 157,9. El aplanamiento de la calibración anterior no se repitió.
- makeline-service, 1 pod: satura en ~140–148 msg/s (CPU 88–96 %). Punto de operación 94,1 msg/s por pod (60 % de CPU; entre los escalones medidos 2 y 3).
- Memoria: no sigue a la carga en ninguno (R² 0,29 y 0,84; 2–4 puntos). Tiers estáticos holgados (rabbitmq 12 % de su límite, store-front 8 %).
- Sugerencias sin avisos: la ráfaga pide 10 pods de order-service (máx. 15) y ~17 de makeline-service (máx. 20).

### 14:18 · Valores adoptados (autorizado por Leafar) · commit `b65ae55`

| Parámetro | Antes | Adoptado | Fuente |
|---|---:|---:|---|
| `HPA_ORDER_METRIC` / `HPA_MAKELINE_METRIC` | cpu / cpu | cpu / cpu | calibración (la memoria no sigue a la carga) |
| `KEDA_ORDER_RPS_PER_POD` | 60 | 157 | 60 % de CPU medido a 158,6 órdenes/s por pod |
| `KEDA_MAKELINE_RATE_PER_POD` | 100 | 94 | 60 % de CPU (ajuste) |
| `KEDA_MAKELINE_QUEUE_PER_POD` | 500 | 470 | 5 s de trabajo por pod |
| `RPS_BASE` → `RPS_PLATEAU` → `RPS_SPIKE` | 40 → 240 → 600 | 105 → 628 → 1570 | 4 pods en la meseta, 10 en la ráfaga |
| `MAKELINE_MAX_REPLICAS` | 10 | 20 | decisión de Leafar |
| `LOAD_MAX_VUS` (y memoria de k6) | 3000 (6 Gi) | 8000 (10 Gi) | decisión de Leafar |

- `render hpa` y `render keda`: mismas réplicas mínimas y máximas y el mismo `behavior` en las dos estrategias; HPA al 60 % de CPU; KEDA con umbral 157 (order-service) y 94 / 470 (makeline-service). `diagrams` regenerado.
- **Desde aquí quedan congelados** `config/experimento.env`, `autoscaling/`, `app/`, `loadtest/` y las versiones de `config/lab.env` (regla 3).
- Perfil (desde que arranca k6): base 0:00–2:00 (105 tx/s) · rampa 2:00–6:00 · meseta 6:00–10:00 (628) · ráfaga 10:00–14:10 (1570) · descenso 14:10–20:20 (105).
- Orden de las corridas: HPA, KEDA, KEDA, HPA, HPA, KEDA.

### 14:20 · `run hpa` (par 1, primera) · **EXCLUIDA** · `hpa-20261130-131912`

- k6 arrancó a las 14:22:57 (CET). Meseta 14:29–14:33, ráfaga 14:33–14:37, descenso hasta 14:43.
- **Hasta la meseta, impecable:** 628 tx/s, ~100 % buenas, order-service 2 → 5 réplicas, makeline-service 1 → 10.
- **En la ráfaga, el arnés se saturó, no el autoscaler:**
  - el pod de k6 usó hasta 3,77 de 4 vCPU del nodo `loadgen`; los VUs pasaron de ~20 a 6.031;
  - store-front (3 pods fijos, límite 1 CPU) estuvo estrangulado por CPU el 56–80 % de los periodos; casi todos los timeouts de k6 son `GET /api/products` a través de store-front;
  - a order-service llegaron ~800–900 órdenes/s de las 1.570 ofrecidas; su CPU media quedó en 55 % (por debajo del 60 %, dentro de la tolerancia del 10 % del HPA) y no pasó de 5 réplicas.
- k6 (resumen propio): 585.647 transacciones, 55,1 % buenas, 86.014 fallidas, **99.596 iteraciones descartadas**. Aviso de calidad de datos → no cuenta. Archivo `EXCLUIDA` creado.
- **Fallo de medición encontrado aquí (v1.3.1, commit `726c257`):** el resumen del CLI decía 45.781 transacciones y 82,95 % de buenas. k6 escribe una serie por fase; al vencer la de una fase, `sum()` la perdía y el total bajaba. Arreglo: `max_over_time(…[1h])` por contador. Comprobado: 585.647 y 322.775, como k6.
- **Decisión de Leafar (14:55):** nodo `loadgen` a `Standard_D8s_v5` (plan: 0 a crear, 3 a cambiar, 0 a destruir; el cambio de tamaño es en el sitio y los otros dos son limpieza de `upgrade_settings`), k6 con 6 vCPU de request y 16 Gi de límite, store-front de 3 a 6 réplicas. Commit `5d8dd30`. **Toca `app/` y `loadtest/`: la serie empieza de nuevo** y esta corrida queda como no comparable.

### 14:48 · `infra-up --yes` (loadgen → D8s_v5) · FALLÓ

- Se aplicaron los cambios de `upgrade_settings` del clúster (31 s) y del pool `app` (25 s), sin tocar nodos. El pool `loadgen` falló: `Error: temporary_name_for_rotation must be specified when updating any of the following properties [… "vm_size" …]`. El nodo siguió en D4s_v5.
- Arreglo: `temporary_name_for_rotation = "loadgentmp"` en `azurerm_kubernetes_cluster_node_pool.loadgen` (el pool `system` ya lo tenía). Plan nuevo: 0 a crear, 3 a cambiar, 0 a destruir. Leafar confirmó el reintento.

### 14:55 · `infra-up --yes` (reintento, rotación del pool loadgen) · OK

- `Apply complete! Resources: 0 added, 3 changed, 0 destroyed.` Pool `loadgen` rotado en 3 min 47 s: nodo `aks-loadgen-36521858-vmss000000`, `Standard_D8s_v5`, 7,82 vCPU y ~26 GiB asignables, con su etiqueta `lab/pool=loadgen` y su taint.

### 15:02 · `app` · OK

- store-front 6/6 réplicas. Sin autoscalers activos.

### 15:03 · `smoke` · OK · `smoke-20261130-140130`

- Cadena de medición OK. `k6_tx_cum` = 1.924 = `tx` del resumen de k6 (arreglo de los acumulados validado de punta a punta).

## Serie de comparación (desde 15:06)

Orden: HPA, KEDA, KEDA, HPA, HPA, KEDA. Configuración `b65ae55` + arnés `5d8dd30` + Terraform `9b85e93`.

### 15:06 · `run hpa` · corrida 1 (par 1) · en curso · `hpa-20261130-140536`

- k6 arrancó a las 15:08:51. Meseta 15:15–15:19, ráfaga 15:19–15:23, fin de carga 15:29.
- **Resultado: EXCLUIDA.** k6 (resumen): 647.684 transacciones, 59,7 % buenas, 99.893 fallidas, **37.560 iteraciones descartadas**, 6.164 VUs como máximo.
- El arnés ya no se saturó: k6 2,8 de 7,8 vCPU; store-front ≤ 364m por pod (límite 1 CPU).
- **Techo de la tienda:** las llegadas a order-service se quedaron en ~1.000–1.165/s **igual con 5 que con 7 pods** (10,8 min: 1.165 con 5; 13,3 min: 1.038 con 7). El límite está en un componente fijo, aguas abajo o arriba (RabbitMQ con una sola cola, o el proxy de store-front); no se confirmó cuál. La latencia del lado servidor de order-service subió a 600–900 ms con la CPU en 58 % de media (estrangulada 10–30 % de los periodos); la de store-front, a ~4 s; los timeouts se repartieron entre `GET /api/products` (45.469) y `POST /api/orders` (35.215).
- HPA: decidió escalar 95 s después del inicio de la ráfaga; primer pod nuevo listo a los 100 s; se quedó en 7 réplicas (CPU media 58 %, dentro de la tolerancia del 10 % sobre el 60 %).
- Descartes de k6: arranca con 400 VUs y debe crear miles en segundos cuando la latencia sube; mientras los crea, descarta. No es falta de CPU.
- **Decisión de Leafar (15:36):** `RPS_SPIKE` 1570 → 950 (7 pods ideales de order-service, 11 de makeline-service; 1,5× la meseta; por debajo del techo medido) y `LOAD_PREALLOCATED_VUS` 400 → 4000. Commit `5fcaec3`. La serie empieza de nuevo.

## Serie 2 de comparación (desde 15:35)

Orden: HPA, KEDA, KEDA, HPA, HPA, KEDA. Perfil 105 → 628 → 950 tx/s.

### 15:35 · `run hpa` · corrida 1 (par 1) · en curso · `hpa-20261130-143451`

- k6 arrancó a las 15:38:53. Meseta 15:45–15:49, ráfaga 15:49–15:53, fin de carga 15:59.
- **Válida.** k6 (resumen): 530.231 transacciones (planeadas ≈ 527.600), 506.795 buenas, 0 fallidas, **0 descartadas**, 4.000 VUs (los preasignados). Sin series faltantes.
- CLI: 95,58 % buenas; ráfaga → decide escalar 94 s, primer pod listo 99 s, capacidad suficiente 104 s; el cliente no volvió a ≥ 99 % sostenido dentro de la ráfaga. order-service máx. 7 réplicas, 84,8 réplicas·min; cola máx. 8.672.
- Revisión a mitad de la ráfaga (15:50:30): k6 0,64 vCPU; store-front 79–91m por pod; HPA order-service 77 %/60 % → 7; makeline-service 84 %/60 % → 14.

### 16:01 · `run keda` · corrida 2 (par 1) · en curso · `keda-20261130-150032`

- k6 arrancó a las 16:02:46. Meseta 16:09–16:13, ráfaga 16:13–16:17, fin de carga 16:23.
- Aviso esperado de KEDA al aplicar: `PollingInterval is configured but is not relevant for scaling` (con `minReplicaCount > 0` consulta el HPA cada 15 s, como en el escenario A).
- **Válida.** k6 (resumen): 530.237 transacciones, 457.167 buenas, 3.455 fallidas, **0 descartadas**, 4.000 VUs. Sin series faltantes.
- CLI: 86,22 % buenas; ráfaga → decide escalar 19 s, primer pod listo 29 s; «capacidad suficiente» no se alcanzó (máx. 6 réplicas contra 7 ideales). order-service 75,5 réplicas·min; cola máx. 874.
- Revisión a mitad de la ráfaga (16:14:30): ScaledObject de order-service en 157,1 órdenes/s por pod con 6 réplicas (950/157 = 6,05: dentro de la tolerancia del 10 %, no sube a 7). makeline-service 86,9 msg/s por pod, cola por pod ~0,6. k6 0,62 vCPU; store-front 71–105m por pod.
- Una corrida no es una medición: sin interpretar hasta tener los pares.

### 16:25 · `run keda` · corrida 3 (par 2) · en curso · `keda-20261130-152428`

- k6 arrancó a las 16:26:42. Meseta 16:33–16:37, ráfaga 16:37–16:41, fin de carga 16:47.
- **Válida.** k6 (resumen): 530.236 transacciones, 444.955 buenas, 15 fallidas, **0 descartadas**, 4.000 VUs. Sin series faltantes.
- CLI: 83,92 % buenas; ráfaga → decide escalar 20 s, primer pod listo 30 s; máx. 6 réplicas (no llega a «capacidad suficiente», 7). order-service 75,5 réplicas·min; cola máx. 1.229.
- Revisión a mitad de la ráfaga (16:38:30): order-service 158,4 órdenes/s por pod con 6 réplicas; makeline-service 92,8 msg/s por pod, cola 0. k6 0,59 vCPU; store-front 76–96m por pod.

### 16:49 · `run hpa` · corrida 4 (par 2) · en curso · `hpa-20261130-154821`

- k6 arrancó a las 16:51:52. Meseta 16:58–17:02, ráfaga 17:02–17:06, fin de carga 17:12.
- **Válida.** k6 (resumen): 530.236 transacciones, 474.287 buenas, 2.441 fallidas, **0 descartadas**, 4.000 VUs. Sin series faltantes.
- CLI: 89,45 % buenas; ráfaga → decide escalar 94 s, primer pod listo 104 s, capacidad suficiente 104 s, cliente recuperado a los 44 s. order-service máx. 7 réplicas, 86,7 réplicas·min; cola máx. 13.914.
- Revisión a mitad de la ráfaga (17:03:30): HPA order-service 78 %/60 % → 7; makeline-service 85 %/60 % → 15. k6 0,63 vCPU; store-front 80–89m por pod.

### 17:20 · Observaciones con los pares 1 y 2 (a pedido de Leafar: latencia y tipo de fallo)

**Latencia del cliente (k6), ms**

| Fase | Medida | HPA p1 | KEDA p1 | KEDA p2 | HPA p2 |
|---|---|---:|---:|---:|---:|
| Meseta | p95 / p99 | 28 / 115 | 49 / 143 | 58 / 172 | 38 / 126 |
| Ráfaga | p50 / p95 / p99 | 30 / 656 / 997 | 245 / 1.314 / 5.000 | 125 / 1.264 / 1.827 | 107 / 1.141 / 5.000 |
| Total | p95 / p99 | 471 / 824 | 899 / 2.615 | 964 / 1.514 | 808 / 1.709 |

**Malas = lentas + con error**

| | HPA p1 | KEDA p1 | KEDA p2 | HPA p2 |
|---|---:|---:|---:|---:|
| Buenas (2xx ≤ 500 ms) | 95,58 % | 86,22 % | 83,92 % | 89,45 % |
| Lentas (2xx > 500 ms) | 4,42 % (23.436) | 13,13 % (69.615) | 16,08 % (85.266) | 10,09 % (53.508) |
| Con error | 0 | 0,65 % (3.455) | 0,00 % (15) | 0,46 % (2.441) |
| Lentas en la ráfaga | 9,82 % | 29,10 % | 35,67 % | 22,46 % |

- Los errores son todos **timeouts del cliente a los 5 s**, casi todos en `POST /api/orders`; Hubble no vio ninguna respuesta 5xx (order-service respondió 201 a todo lo que le llegó). Aparecen en una corrida de cada estrategia, solo en la ráfaga.
- **Hallazgo: la equivalencia de umbrales no se cumple en operación.** CPU media por pod de order-service: meseta HPA 62 % / 59 %, KEDA 70 % / 69 %; ráfaga HPA 63 % / 62 %, KEDA 67 % / 68 %. Réplicas en la meseta: HPA 4,2 y 4,7 de media (máx. 5), KEDA 4,0 (máx. 4). En la calibración (2 pods) 157 órdenes/s por pod eran 59–60 % de CPU; en las corridas, con más pods y el sistema entero cargado, son ~70 %. KEDA apunta en la práctica al ~70 % y el HPA al 60 %: menos pods y más calientes, más latencia. La diferencia de latencia mezcla velocidad de reacción (lo que se quiere medir) y punto de operación (un sesgo de la calibración).
- Estimación con datos de las corridas (no adoptada): para el 60 % real, el umbral de KEDA rondaría 133 órdenes/s por pod.
- **Decisión de Leafar (17:22): no se repiten las pruebas.** La serie 2 es la definitiva. El artefacto final de evaluación debe incluir: latencia por fase (p50/p95/p99), malas separadas en lentas y con error, y el sesgo del punto de operación (KEDA ~70 % de CPU frente a 60 % del HPA) explicado.
- Informe: filas nuevas «lentas» y «con error» (total y ráfaga), commit `a586786`.

### 17:25 · Calidad de datos: pérdidas de Hubble (encontrado al preparar el artefacto final)

- El informe marcaba los dos pares como no válidos: «Hubble perdió hasta 23.4K eventos/s».
- Desglose por fuente (Prometheus, ventana de cada corrida): `hubble_ring_buffer` 8,1 M / 4,4 M / 2,7 M / 3,1 M eventos; `observer_events_queue` 0 / 0 / 1.355 / 0; `perf_event_ring_buffer` 0 en todas. Las del ring buffer son flujos que los consumidores de la API (hubble-relay → agente de KubeBolt) no alcanzaron a leer; no afectan a las métricas de Prometheus. **Sí pueden afectar a las vistas de flujos de KubeBolt durante la ráfaga** (Reliability, mapa de tráfico): sus capturas de la ráfaga pueden mostrar menos flujos de los reales.
- Prueba directa de la señal: en meseta y ráfaga, las órdenes que Hubble vio llegar a order-service fueron el 99,96–100,07 % de lo que envió k6, en las cuatro corridas. En `keda-20261130-152428`: 1.355 eventos perdidos de 22.924.456 procesados (0,006 %); Hubble contó 531.888 POST frente a 530.236 transacciones de k6.
- Arreglo (commit `3445597`): `hubble_lost_events` excluye `hubble_ring_buffer` y `hubble_ring_buffer_lost` lo registra aparte; nuevo control que bloquea si la señal se aparta más de un 3 % de k6. Series de pérdidas reexportadas para las 4 corridas válidas (original en `series.antes-reexport.json`, detalle en `REEXPORTADO.txt`). `npm test` 60/60.
- **Decisión de Leafar (17:24):** juzgar por la señal; las pérdidas de eventos quedan como aviso no bloqueante. **Cambio de regla hecho después de ver los datos**: se documenta en el artefacto final.
- También corregido al preparar el artefacto: `report serie` ordenaba las corridas por nombre y no por fecha (commit `b9ba0e9`).

### 17:14 · `run hpa` · corrida 5 (par 3) · en curso · `hpa-20261130-161328`

- k6 arrancó a las 17:16:58. Meseta 17:23–17:27, ráfaga 17:27–17:31, fin de carga 17:37.
- **Válida.** k6 (resumen): 530.237 transacciones, 474.980 buenas, 4.639 fallidas, **0 descartadas**, 4.000 VUs.
- CLI: 89,58 % buenas; ráfaga → decide escalar 89 s, primer pod listo 99 s, capacidad suficiente 99 s, cliente recuperado a los 54 s. order-service máx. 7 réplicas, 86,6 réplicas·min; cola máx. 14.313.
- Arrancó antes del arreglo de las pérdidas de Hubble: su serie `hubble_lost_events` se reexporta al final con la consulta nueva.

### 17:39 · `run keda` · corrida 6 (par 3) · en curso · `keda-20261130-163835`

- k6 arrancó a las 17:40:49. Meseta 17:46–17:50, ráfaga 17:50–17:54, fin de carga 18:01.

- **Válida con aviso.** k6 (resumen): 529.977 transacciones, 442.108 buenas, 5.720 fallidas, **259 descartadas** (0,05 %; empezaron en t = 795 s, dentro de la ráfaga, al necesitar 4.193 VUs con 4.000 preasignados). Señal de KEDA: 99,2 % de lo enviado por k6.
- CLI: 83,42 % buenas; ráfaga → decide escalar 20 s, primer pod listo 30 s, capacidad suficiente 240 s (máx. 8 réplicas). 80,0 réplicas·min; cola máx. 818.
- **Decisión de Leafar (18:05):** aceptar el par 3 y documentarlo. Regla nueva: los descartes de k6 bloquean a partir del 1 % de la demanda (commit `e2074e0`). Segunda regla relajada después de ver los datos; consta en el artefacto.
- Serie `hpa-20261130-161328` reexportada (pérdidas de Hubble) con la consulta corregida.

### 18:04 · Informes y artefacto final

- `report` por par: `comparacion-20261130-170455` (par 1), `-170502` (par 2, aviso no bloqueante de 17,5 eventos/s perdidos por Hubble), `-170503` (par 3, aviso no bloqueante de 259 descartes). `report serie`: `serie-20261130-170448`, **3 pares válidos**.
- **Se sostiene en 3 de 3 pares:** KEDA decide escalar antes (mediana 20 s contra 94 s) y tiene antes el primer pod (30 s contra 99 s); usa menos réplicas·min (75,5 contra 86,6 en order-service; 122,6 contra 150,0 en makeline-service); cola máxima menor (874 contra 13.914) y menos atraso. El HPA logra más transacciones buenas (89,58 % contra 83,92 %), menos lentas, mejor p95 en la ráfaga (1.141 contra 1.314 ms) y menos tiempo por debajo de las réplicas ideales (260 s contra 345 s).
- **No concluyente:** errores (timeouts), tasa de error, tiempo con el SLO incumplido, p99 en la ráfaga (timeout de 5 s en 4 de 6 corridas), p95 en la rampa.
- **Lectura:** la ventaja de velocidad de KEDA viene de la señal; la desventaja de latencia coincide con un punto de operación más caliente (CPU 66–70 % en la meseta contra 59–63 % del HPA), por el umbral calibrado con 2 pods. No se repitió con un umbral corregido (decisión de Leafar).
- Artefacto final: (artefacto privado del autor) (incluye los 4 informes del laboratorio). Parámetros: (artefacto privado del autor)
- PNG de los diagramas en `docs/img/png/` (claro y oscuro, 2×).

### 18:22 · `infra-down --yes` · OK

- Plan aprobado por Leafar: 4 recursos a destruir (`rg-hpa-vs-keda`, `aks-hpa-vs-keda`, pools `app` y `loadgen`). `Destroy complete! Resources: 4 destroyed.` a las 18:31. Comprobado: `az group exists` da `false` para `rg-hpa-vs-keda` y para el grupo de nodos `MC_rg-hpa-vs-keda_aks-hpa-vs-keda_spaincentral`. `config/cluster.env` borrado por el CLI.
- El contexto `aks-hpa-vs-keda` sigue en el kubeconfig de Leafar y apunta a un clúster que ya no existe.
- Coste aproximado de la sesión: clúster activo de 13:25 a 18:31 (~5 h).

### 18:35 · Newsletter «Kubernetes sin drama», edición 6

- Artículo y post de anuncio preparados con las cifras de `serie-20261130-170448` (medianas de 3 pares). Hoja de publicación: (artefacto privado del autor). Archivos en `Claude outputs/newsletter/edicion-06-*` y `Claude outputs/linkedin/post-2026-12-01-hpa-keda-tarjeta.png`.
- Capturas de KubeBolt de Leafar (39, en 6 carpetas, una por corrida de la serie 2) recortadas para quitar el marco del navegador, las pestañas y el dock. Usadas: mapa en la meseta (corrida 1) y monitor de order-service en la ráfaga (corrida 2).
- Pendiente antes de publicar: hacer público este repositorio (revisado: el historial no contiene el ID de la suscripción, la IP ni la URL real del clúster).
