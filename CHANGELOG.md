# Registro de cambios

## 1.4.2 — 2026-11-30

- **El nodo `loadgen` por defecto no alcanzaba para k6.** Desde la 1.3.1 el Job de k6 pide 6 vCPU, pero `loadgen_vm_size` seguía por defecto en `Standard_D4as_v5` (4 vCPU): con la configuración por defecto, el pod de k6 habría quedado Pending. La primera ejecución no lo vio porque su `terraform.tfvars` pedía un D8s_v5. Ahora el valor por defecto es `Standard_D8as_v5`, y `preflight` falla si el nodo `loadgen` tiene menos vCPU de las que pide k6 más una. Prueba nueva.
- `terraform.tfvars.example`: 28 vCPU por defecto y equivalentes Intel (`Standard_D4s_v5` y `Standard_D8s_v5`) para cuando Azure responde `AllocationFailed`.
- `config/experimento.env`: los comentarios ya no marcan como estimados valores que salen de la calibración.
- README: requisitos (28 vCPU, `make` opcional, KubeBolt solo para observar), la serie de 3 pares con `make report-serie`, cómo calibrar con un número de pods realista, resultados de la primera ejecución y estado de la verificación al día.

## 1.4.1 — 2026-11-30

- **`Makefile`.** La documentación y el propio CLI («Siguiente paso: make platform») usan `make <comando>`, pero el repositorio no tenía `Makefile`: cualquier `make` fallaba con «No rule to make target». Ahora cada objetivo llama a `node scripts/lab.mjs`, con los argumentos extra en `ARGS` (`make infra-up ARGS=--yes`, `make check ARGS="--minutes 30"`). Probado con GNU Make 3.81: `make help`, `make test` y todos los objetivos en simulación (`make -n`).
- `report serie` se invoca con `make report-serie` (un objetivo de make no puede llevar un espacio).

## 1.4.0 — 2026-11-30

La fase de subida brusca de carga se llama «ráfaga».

- **Por qué:** la palabra anterior es malsonante en algunos países hispanohablantes, y el laboratorio se publica para lectores de España y LATAM.
- **Identificador:** la fase pasa a llamarse `rafaga` en el perfil de k6 (`loadtest/k6/perfil.js`), en la etiqueta `phase` que k6 pone a cada transacción y en las claves del informe (`p95-rafaga`, `decide-rafaga`…). Etiqueta visible: «Ráfaga». Solo cambia el nombre: la carga es la misma.
- **Resultados ya guardados:** se renombró la fase en los `meta.json` y `series.json` locales (originales en `*.antes-renombre.json`, nota en `RENOMBRADO.txt`). El informe de la serie da exactamente los mismos números y veredictos que antes del cambio.
- **Calibración:** la columna de los niveles fijos pasa a llamarse «Máximo de CPU por pod» y «Máximo de memoria por pod».
- Documentación, README, bitácora y diagramas actualizados. La bitácora ya no nombra otros contextos de kubectl del autor.

## 1.3.1 — 2026-11-30

Primera ejecución real en AKS: arreglos.

- **Respuestas y latencia de order-service contaban un tercio del tráfico.** En el smoke, `order_responses_by_status` daba 10,6 resp/s contra 29,9 llegadas/s. Causa, comprobada en Prometheus: Hubble solo etiquetó el workload del otro extremo en 658 de 1.924 POST (los que venían de un store-front en el mismo nodo); el resto llegaba con el namespace pero sin `destination_workload`. La consulta exigía `destination_workload="store-front"`. Ahora se mide en el proxy del propio order-service (`source_workload="order-service",reporter="server"`, solo POST), que cuenta las 1.924, igual que k6 y que las llegadas. Afecta a `order_responses_by_status` y a `order_server_p95` (gráfico de latencia del informe). La señal de KEDA no estaba afectada: no filtra por el origen. Prueba nueva para que no vuelva.
- **Los valores por pod salían a la mitad durante los primeros minutos de cada prueba.** En la primera calibración, `pods_running` contó 4 pods de order-service y 2 de makeline-service durante 3,5 min cuando había 2 y 1 (`kube_deployment_status_replicas_ready` y `kube_pod_container_status_running` lo confirman). Causa: el laboratorio reinicia la tienda antes de cada prueba y cAdvisor sigue publicando unos minutos las series de los contenedores que ya terminaron; la consulta contaba esas series, y la de memoria sumaba la de los pods muertos (239 Mi en vez de 128 Mi en order-service). Partía por la mitad las órdenes y la CPU por pod de los escalones 1 a 4, y con eso el codo y el punto de operación de makeline-service. Ahora `pods_running` cuenta `kube_pod_container_status_running == 1` y `memory_bytes` suma solo los contenedores que kube-state-metrics ve en ejecución. Comprobado contra Prometheus en el instante de la falla: 2 pods y 127,8 Mi. La CPU no estaba afectada (la tasa de un contenedor muerto es 0). Afectaba también a las corridas: CPU y memoria por pod al inicio y tras bajar réplicas. Prueba nueva.
- **Los totales de k6 bajaban al final de la corrida.** En la primera corrida, el resumen dio 45.781 transacciones y 82,95 % de buenas; el resumen de k6 dice 585.647 y 55,1 %. Causa: k6 escribe una serie por fase y, cuando una fase termina, su serie deja de actualizarse y Prometheus la da por vencida a los 5 min; `sum(k6_tx_total{…})` la perdía y el acumulado bajaba (el 45.781 era solo el descenso). Ahora cada contador se toma con `max_over_time(…[1h])`, que en un contador es su último valor aunque ya no se actualice. Comprobado contra Prometheus: 585.647 y 322.775, igual que k6. Afectaba al total de transacciones, a la fracción de buenas y a la tasa de error de toda la corrida (los valores por fase y las tasas estaban bien). Prueba nueva.
- **Terraform no podía cambiar el tamaño del nodo `loadgen`.** `apply` falló con «`temporary_name_for_rotation` must be specified when updating … vm_size»; `plan` no lo anticipaba. El pool `system` ya lo tenía y a `loadgen` le faltaba. Ahora lleva `temporary_name_for_rotation = "loadgentmp"`.
- **Informe: las transacciones malas se separan en lentas y con error.** «Transacciones que NO cumplieron» mezclaba respuestas 2xx fuera del SLO de latencia con errores (HTTP no 2xx, red o timeout). En las corridas reales casi todas las malas eran lentas y los errores, timeouts de 5 s del cliente; no es lo mismo. Filas nuevas en el informe (total y ráfaga) y en los gráficos par a par del informe de serie. Prueba nueva.
- **`report serie` ordenaba las corridas por nombre, no por fecha.** Todas las `hpa-*` quedaban antes que las `keda-*` y los pares salían mal (o el informe se negaba a armarlos). Ahora se ordenan por la marca de tiempo del id. Prueba nueva.
- **Pérdidas de Hubble: se separan las que afectan a las métricas.** El aviso sumaba todas las fuentes de `hubble_lost_events_total`. En la ráfaga, hasta 23.000 eventos/s eran de `hubble_ring_buffer`: flujos que los consumidores de la API (hubble-relay, agente de KubeBolt) no alcanzaron a leer, sin efecto en las métricas (las llegadas medidas coincidieron con k6 al 100,0 %). Ahora `hubble_lost_events` excluye esa fuente y `hubble_ring_buffer_lost` la registra aparte. Las series de las corridas ya hechas se volvieron a exportar con la consulta nueva (original en `series.antes-reexport.json`, detalle en `REEXPORTADO.txt`).
- **Calidad de datos: la señal de KEDA se comprueba directamente.** Nuevo control: en cada fase estable, las órdenes que Hubble ve llegar a order-service deben estar entre el 97 % y el 103 % de lo que envió k6; si no, la corrida no cuenta. Las pérdidas de eventos de Hubble pasan a ser un aviso que no bloquea. **Este cambio de regla se hizo después de ver los datos** (decisión de Leafar): una corrida perdió 1.355 de 22,9 millones de eventos (0,006 %) con la señal completa (531.888 POST contados frente a 530.236 enviados), y la regla anterior (> 1 evento/s) la habría descartado.
- **Diagrama de arquitectura: réplicas fijas desde `app/`.** Decía «3 réplicas fijas» de store-front escrito en el código; tras pasar a 6 quedó desactualizado. Ahora `diagrams` lee `replicas:` de `app/store-front.yaml` y `app/product-service.yaml`. Prueba nueva.
- **Descartes de k6: bloquean a partir del 1 % de la demanda.** Antes bloqueaba cualquier descarte. **Cambio hecho después de ver los datos** (decisión de Leafar): la última corrida KEDA descartó 259 de 530.236 transacciones (0,05 %) al crear VUs por encima de los 4.000 preasignados en la ráfaga. Por debajo del 1 % queda como aviso. Prueba nueva.
- README, «Estado de la verificación»: qué quedó comprobado en AKS y el `AllocationFailed` con `Standard_D4as_v5` en `spaincentral`.

## 1.3.0 — 2026-11-30

Informe de serie: ¿la conclusión se sostiene entre pares?

- **Por qué:** `report` compara una corrida de cada estrategia, pero la regla del laboratorio exige al menos tres por estrategia y mirar si la conclusión se repite entre pares. Eso se hacía a mano.
- **`report serie [ids…]`** (`npm run report-serie`): junta las corridas HPA y KEDA de `results/` en orden cronológico y las agrupa en pares consecutivos. Un par con dos corridas de la misma estrategia detiene el informe en vez de adivinar. Una corrida queda fuera si tiene el archivo `results/<id>/EXCLUIDA` (su contenido es el motivo).
- **Criterio:** un indicador «se sostiene» si el mismo ganador se repite en todos los pares válidos y hay al menos 3. Si no, es «no concluyente» o «faltan pares», con el recuento. No hay intervalos de confianza: con tres repeticiones lo que se mide es la consistencia de la dirección, y el informe lo dice.
- **Pares con avisos de calidad de datos** (series faltantes, iteraciones descartadas por k6, eventos perdidos por Hubble, demanda distinta): se muestran atenuados y no cuentan. El aviso de techo de réplicas no excluye el par: es un resultado.
- **Gráficos:** un gráfico de puntos por indicador clave (HPA y KEDA en cada par, unidos por la diferencia) y todas las corridas superpuestas en el tiempo (réplicas de order-service contra las ideales, y transacciones dentro del SLO).
- **Configuración:** avisa si las corridas de la serie no comparten `config/experimento.env`.
- `render.mjs`: `warnings()` se apoya en `warningItems()`, que distingue los avisos que bloquean; las filas clave llevan `key` y `unitScale`. Sin cambios en los números del informe por par.
- 10 pruebas nuevas (52 en total). Probado con corridas sintéticas, todavía no con corridas reales.

## 1.2.0 — 2026-11-26

Candado de contexto: el CLI solo actúa sobre el clúster que creó `infra-up`.

- **Por qué:** `platform`, `app`, `agent` y `clean` actuaban sobre el contexto que kubectl tuviera activo, sin comprobar cuál era. Con otro clúster seleccionado, `platform` habría instalado Cilium ahí.
- **`infra-up`** anota en `config/cluster.env` (no se versiona) el contexto y el servidor del clúster recién creado. Si kubectl no quedó en ese contexto, no registra nada y lo dice.
- **Los comandos de clúster** (`platform`, `app`, `agent`, `smoke`, `check`, `calibrate`, `run`, `status`, `clean`) se niegan a correr si falta el registro, si el contexto no está en el kubeconfig, si su servidor cambió o si kubectl apunta a otro.
- **Contexto fijado:** cada `kubectl` lleva `--context` y cada `helm`, `--kube-context`. Cambiar de contexto en otra terminal a mitad de una corrida ya no desvía nada.
- **`infra-down`** comprueba que el estado de Terraform quedó vacío antes de decir que se eliminó todo, y borra el registro.
- `CLAUDE.md`, `README.md` y `docs/04-decisiones.md` describen el candado y su límite: cubre al CLI, no a los `kubectl` escritos a mano.
- 11 pruebas nuevas (42 en total). Ensayado con `kubectl`, Helm, Terraform y `az` simulados; no con un kubeconfig real.

## 1.1.1 — 2026-11-26

- **`CLAUDE.md`:** contexto, orden de trabajo y reglas para ejecutar el laboratorio con un agente de Claude Code. Cubre la comprobación del contexto de kubectl, la aprobación de lo que crea o borra recursos, qué queda congelado entre corridas, cómo registrar los arreglos y dónde mirar cuando algo falla.
- Sin cambios en el código ni en el experimento.

## 1.1.0 — 2026-11-22

Diagramas en la documentación.

- **Cuatro diagramas** en `docs/img/`: arquitectura del clúster, las dos señales que se comparan, qué hace el laboratorio de principio a fin y perfil de carga con los pods ideales por fase. Se leen en tema claro y oscuro.
- **Integrados** en el README, en el análisis previo y en el diseño del experimento.
- **`make diagrams`** (o `npm run diagrams`): los genera desde `config/`, así que versiones, réplicas y perfil son los de tu configuración. Conviene regenerarlos después de adoptar los valores de la calibración.
- 6 pruebas nuevas para los diagramas (31 en total).

## 1.0.0 — 2026-11-22

Primera versión del laboratorio.

- **Infraestructura:** Terraform (`azurerm` 5.14) para AKS 1.36 en modo BYO CNI, con tres node pools (sistema, aplicación, generador de carga).
- **Plataforma:** Cilium 1.20.5 con Hubble (relay, UI, métricas L7), Prometheus 3.16, kube-state-metrics, KEDA 2.21.1 y agente de KubeBolt 1.4.10 con flujos de Hubble.
- **Aplicación:** AKS Store Demo 2.2.0 recortada a la ruta de la transacción, con visibilidad L7.
- **Estrategias:** HPA por recursos (CPU, memoria o ambas, configurable por microservicio) y KEDA por demanda (llegadas HTTP medidas por Hubble y profundidad de la cola de RabbitMQ), con límites de réplicas y política de escalado idénticos.
- **Carga:** k6 2.4 dentro del clúster, modelo abierto, perfil de cinco fases (base, rampa, meseta, ráfaga, descenso).
- **Análisis de carga (`make calibrate`):** escalera con réplicas fijas que mide CPU y memoria de cada microservicio contra la demanda, recomienda la métrica del HPA y propone umbrales y perfil.
- **Informe (`make report`):** indicadores de cliente, agilidad, eficiencia y tramo asíncrono, con gráficos, en HTML y Markdown.
- **CLI** en Node sin dependencias, con 25 pruebas automáticas de la lógica.
