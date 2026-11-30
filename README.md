# HPA vs KEDA — LÉEME

Laboratorio para comparar dos estrategias de autoescalado frente a la misma carga de transacciones de un eCommerce, sobre AKS con Cilium + Hubble, observado con KubeBolt.

- **Escenario A — HPA nativo:** escala según el uso de recursos de los pods (CPU, memoria o ambas, según lo que diga el análisis de carga de cada microservicio).
- **Escenario B — KEDA:** escala según la demanda (órdenes por segundo que llegan, medidas por Hubble, y profundidad de la cola).

Todo lo demás es idéntico en los dos escenarios: la tienda, los recursos de cada pod, las réplicas mínimas y máximas, la política de escalado (`behavior`) y la carga. Lo único que cambia es la señal.

![Las dos señales que se comparan: el HPA mide el uso de CPU o memoria de los pods; KEDA mide las órdenes que llegan y la cola. En ambos decide el mismo controlador HPA.](docs/img/senales.svg)

Versión 1.4.2 · ver [CHANGELOG.md](CHANGELOG.md)

## Qué necesitas

- `az`, `terraform` (≥ 1.9), `kubectl`, `helm` y `node` (≥ 20) en tu equipo, y `make` si quieres usar los atajos (`npm run` hace lo mismo). No se instala nada más: los scripts no tienen dependencias.
- Una suscripción de Azure con cuota para 28 vCPU: 5 nodos `Standard_D4as_v5` y 1 `Standard_D8as_v5` para k6. `make preflight` revisa la cuota, pero no la capacidad disponible en la región en ese momento (ver «Estado de la verificación»).
- Un token de ingesta de KubeBolt Cloud para `make agent`. Solo hace falta para seguir el experimento en KubeBolt: las mediciones salen de Prometheus y k6.

Tu equipo solo ejecuta comandos: el clúster y el generador de carga corren en Azure.

## Arquitectura

![Arquitectura: un clúster AKS con tres node pools. k6 corre en el pool loadgen; la tienda, en el pool app; Prometheus, KEDA y Hubble Relay, en el pool system. Cilium y el agente de KubeBolt corren en cada nodo.](docs/img/arquitectura.svg)

Una compra entra por `store-front`, pasa por `order-service` (tramo síncrono), queda en la cola de RabbitMQ y la procesa `makeline-service` (tramo asíncrono). Solo esos dos servicios, los de borde más marcado en el diagrama, se autoescalan.

## Pasos

![Qué hace el laboratorio: preparar el clúster, validar y analizar la carga, correr la misma prueba con HPA y con KEDA, y comparar en un informe.](docs/img/flujo.svg)

```bash
# 0. Configuración mínima
cp infra/terraform/terraform.tfvars.example infra/terraform/terraform.tfvars   # define location
cp config/kubebolt.env.example config/kubebolt.env                             # pega el token

# 1. Preparación (≈ 25 min)
make preflight      # herramientas, sesión de Azure, cuota, configuración
make infra-up       # AKS con Terraform (3 node pools)
make platform       # Cilium + Hubble, Prometheus, kube-state-metrics, KEDA
make app            # la tienda (AKS Store Demo 2.2.0)
make agent          # conecta el clúster a KubeBolt con los flujos de Hubble

# 2. Validar y analizar ANTES de comparar (≈ 15 min)
make smoke          # 2 min de carga mínima: ¿llega cada métrica?
make calibrate      # análisis de carga: CPU y memoria de cada servicio vs demanda

# 3. Revisa config/experimento.sugerido.env y copia a config/experimento.env lo que adoptes
make render-hpa     # así queda el HPA
make render-keda    # así quedan los ScaledObject
make diagrams       # opcional: los diagramas de docs/img con tus valores

# 4. El experimento: 3 pares en orden alternado (≈ 25 min cada corrida)
make run-hpa && make run-keda     # par 1
make run-keda && make run-hpa     # par 2
make run-hpa && make run-keda     # par 3
make report         # la última corrida de cada estrategia: results/comparacion-<fecha>/informe.html
make report-serie   # ¿la conclusión se repite en los 3 pares?: results/serie-<fecha>/informe.html

# 5. Al terminar
make infra-down     # borra todo lo de Azure; results/ queda en tu disco
```

`make` sin argumentos lista todos los comandos. `make status` muestra el estado y `make clean` deja la tienda sin autoscaler ni pruebas en curso.

Cada objetivo de `make` tiene su equivalente en npm (`npm run preflight`, `npm run run-hpa`, `npm run report`…), y los dos llaman a `node scripts/lab.mjs <comando>`. Los argumentos extra van en `ARGS`: `make infra-up ARGS=--yes`, `make check ARGS="--minutes 30"`.

**Candado de contexto.** `make infra-up` anota en `config/cluster.env` el clúster que creó Terraform. Los comandos que tocan el clúster (`platform`, `app`, `agent`, `smoke`, `check`, `calibrate`, `run-*`, `status`, `clean`) se niegan a correr si kubectl apunta a otro, y fijan ese contexto en cada llamada a kubectl y a Helm, así que cambiar de contexto en otra terminal a mitad de una corrida no desvía nada. El candado cubre al CLI: los `kubectl` que escribas a mano siguen yendo al contexto que tengas activo.

**Si lo ejecutas con un agente de Claude Code:** [CLAUDE.md](CLAUDE.md) le da el contexto, el orden de trabajo y las reglas (qué necesita tu aprobación, qué no se toca entre corridas, cómo registrar los arreglos). Son instrucciones, no un candado: lo que crea o borra recursos de Azure apruébalo tú en cada caso.

## El paso que no conviene saltarse: `make calibrate`

`config/experimento.env` trae los valores calibrados en la primera ejecución (AKS en `spaincentral`, con los tamaños de VM de este repositorio). Sirven de punto de partida, pero dependen del clúster: en otro entorno, calibra antes de comparar. La calibración corre una escalera de carga con réplicas fijas y sin autoscaler, y responde dos preguntas por microservicio:

1. **¿Qué métrica darle al HPA?** Mide cómo se mueven CPU y memoria con la carga (pendiente, R², cuál llega antes a su límite y si la memoria se libera cuando la carga baja) y recomienda `cpu`, `memory` o `cpu+memory`, con la evidencia.
2. **¿Cuánto atiende un pod en ese punto de operación?** Con eso fija el umbral de KEDA y el tamaño del perfil de carga, para que las dos estrategias tengan el mismo objetivo en régimen y la comparación sea pareja.

Deja el detalle en `results/cal-<fecha>/analisis-de-carga.md` y las sugerencias en `config/experimento.sugerido.env`. No aplica nada por su cuenta: tú decides.

Calibra con un número de pods parecido al que tendrás en la meseta (`CAL_ORDER_REPLICAS`). En la primera ejecución se calibró con 2: el umbral de KEDA salió demasiado alto, y con 4 pods en marcha dejaba la CPU al 66–70 % en lugar del 60 % previsto.

## Qué queda en `results/`

Cada corrida guarda todo lo necesario para rehacer el análisis sin clúster:

| Archivo | Contenido |
|---|---|
| `meta.json` | Configuración exacta, fases del perfil, instante de inicio |
| `series.json` | Series de Prometheus cada 5 s: demanda, réplicas, CPU, memoria, cola, latencia |
| `estrategia.yaml` | El manifiesto que se aplicó |
| `k6.log`, `k6-resumen.json` | Salida y resumen de k6 |
| `hpa-linea-de-tiempo.txt`, `hpa-describe.txt`, `eventos.json`, `pods.json` | Evidencia de Kubernetes |

`make report` compara la última corrida de cada estrategia (o las que indiques: `node scripts/lab.mjs report <id-hpa> <id-keda>`) y genera `informe.html` (gráficos e indicadores), `informe.md` e `indicadores.json`.

`make report-serie` responde la otra pregunta: si la conclusión se repite. Junta todas las corridas HPA y KEDA de `results/` en orden cronológico, las agrupa en pares consecutivos (por eso el orden alternado HPA, KEDA, KEDA, HPA…) y marca cada indicador como «se sostiene» solo si el mismo ganador se repite en todos los pares válidos, con al menos tres. Los pares con avisos de calidad de datos se muestran atenuados y no cuentan. Para dejar fuera una corrida, crea `results/<id>/EXCLUIDA` con el motivo dentro; también puedes indicar los ids en orden: `make report-serie ARGS="<id1> <id2> …"`. Genera `results/serie-<fecha>/informe.html` con la tabla de consistencia, un gráfico de puntos por indicador (HPA y KEDA en cada par) y todas las corridas superpuestas en el tiempo.

## Costo y limpieza

Con los tamaños por defecto (cinco VM de 4 vCPU y una de 8 vCPU para k6) el laboratorio cuesta del orden de 1,2 a 1,8 USD por hora a precio de lista; confírmalo en la calculadora de Azure para tu región. Una sesión completa, con calibración y tres pares, lleva unas cuatro horas si nada falla; la primera ejecución, con los arreglos, tuvo el clúster encendido unas cinco. `make infra-down` elimina el grupo de recursos completo.

## Resultados de la primera ejecución

AKS en `spaincentral`, 30 de noviembre de 2026: 6 ejecuciones válidas en 3 pares, en orden alternado, y 2 descartadas. Ráfaga de 628 a 950 tx/s. Las cifras son medianas de las 3 corridas de cada estrategia, y cada fila se repitió en los 3 pares.

| Indicador | HPA (CPU) | KEDA (demanda) |
|---|---:|---:|
| Decide escalar tras la ráfaga | 94 s | 20 s |
| Primer pod nuevo listo | 99 s | 30 s |
| Réplicas·minuto de `order-service` | 86,6 | 75,5 |
| Cola máxima (mediana de los máximos de cada corrida) | 13.914 | 874 |
| Transacciones 2xx en 500 ms o menos | 89,6 % | 83,9 % |
| Latencia p95 del cliente durante la ráfaga | 1.141 ms | 1.314 ms |

No se repitieron en los 3 pares, y por eso no se afirman: los errores (casi todos timeouts del cliente a los 5 s), el p99 durante la ráfaga y el tiempo con el SLO incumplido. Que un resultado se repita en 3 pares indica reproducibilidad en estas condiciones, no significancia estadística.

KEDA reaccionó antes, consumió menos réplicas y casi no dejó cola. El HPA dio mejor latencia al cliente. Con el umbral configurado (157 órdenes/s por pod, calibrado con 2 pods), los pods de KEDA trabajaron al 66–70 % de CPU frente al 59–63 % del HPA, y el HPA usó un 18 % más de réplicas que la referencia teórica; ese margen ayuda a explicar su mejor latencia. Bajar el umbral (unas 133 órdenes/s por pod según estos datos) o añadir un disparador de CPU al ScaledObject son las dos variantes a probar; no se midieron.

El detalle de cada corrida, lo que falló y cómo se arregló está en la [bitácora](docs/bitacora.md).

## Estructura

```
config/        lab.env (versiones) · experimento.env (parámetros) · kubebolt.env (token, no se versiona) · cluster.env (lo escribe infra-up)
infra/         Terraform: AKS en modo BYO CNI + 3 node pools
platform/      Valores de Cilium, KEDA, kube-state-metrics, agente de KubeBolt · Prometheus
app/           La tienda (kustomize) y la política de visibilidad L7
autoscaling/   hpa/ y keda/ — las dos estrategias, como plantillas
loadtest/      Script de k6, perfil de carga y Job
scripts/       CLI (lab.mjs), análisis, informe y diagramas · scripts/test: pruebas sin clúster
docs/          Análisis previo, diseño del experimento, guía de KubeBolt, decisiones · docs/img: diagramas
CLAUDE.md      Contexto y reglas para ejecutar el laboratorio con un agente de Claude Code
results/       Salida de cada corrida
```

## Documentación

1. [Análisis previo de las dos estrategias](docs/01-analisis-previo.md) — cómo funciona cada una, qué se ajusta y por qué.
2. [Diseño del experimento](docs/02-diseno-del-experimento.md) — perfil de carga, indicadores y amenazas a la validez.
3. [Qué mirar en KubeBolt](docs/03-guia-kubebolt.md) — durante y después de cada corrida.
4. [Decisiones y alternativas](docs/04-decisiones.md) — por qué BYO Cilium, por qué esta app, qué quedó fuera.
5. [Bitácora de la primera ejecución](docs/bitacora.md) — cada paso, qué corridas cuentan, qué falló y cómo se arregló.

Los diagramas viven en `docs/img/`: [arquitectura](docs/img/arquitectura.svg), [las dos señales](docs/img/senales.svg), [qué hace el laboratorio](docs/img/flujo.svg) y [perfil de carga](docs/img/perfil-de-carga.svg). Se generan con `make diagrams` a partir de `config/`, así que muestran tus versiones, réplicas y perfil. Si adoptas los valores de la calibración, vuelve a generarlos. En `docs/img/png/` está cada uno en PNG (1.920 px de ancho, fondo claro), para usarlos fuera de GitHub.

## Estado de la verificación

El proyecto se escribió sin acceso a un clúster y su primera ejecución real fue el 30 de noviembre de 2026 en AKS (`spaincentral`).

**Comprobado en AKS (30-nov-2026)**

- Todos los comandos: `preflight`, `infra-up` (Terraform con `azurerm` 5.15.0; Kubernetes 1.36.5), `platform`, `app`, `agent`, `smoke`, `calibrate` (3 veces, la última con escalones hasta 440 tx/s), `run` (6 corridas válidas en 3 pares y 2 descartadas), `report`, `report serie` e `infra-down`. Hubo que corregir cinco errores de medición y reforzar el arnés de carga (detalle en el CHANGELOG 1.3.1 y en la [bitácora](docs/bitacora.md)).
- Llegaron a Prometheus todas las series, también las que solo existen con autoscaler (`hpa_desired`, `keda_metric_value`, `keda_scaler_errors`). Las órdenes que ve Hubble coinciden con las que envía k6 (entre el 99,2 % y el 100,1 % en las fases estables).
- El candado de contexto, con el kubeconfig real: registró `aks-hpa-vs-keda` y todas las llamadas llevaron ese contexto.
- **Techo de la tienda:** con un solo RabbitMQ y store-front fijo, la tienda no pasa de ~1.000–1.100 órdenes/s, tenga order-service 5 o 7 pods. Una ráfaga por encima de eso mide el techo, no al autoscaler.
- **Generador de carga:** con 6.000 VUs activos, k6 llegó a usar 3,8 vCPU. Por eso el Job pide 6 vCPU y el nodo `loadgen` es de 8, y `preflight` avisa si es más chico.
- **Equivalencia de umbrales:** el umbral de KEDA calibrado con 2 pods (60 % de CPU) resultó un 66–70 % de CPU en las corridas, con 4 pods o más.
- **Capacidad de la región:** con `Standard_D4as_v5`, `infra-up` falló con `AllocationFailed` en `spaincentral` aunque había cuota; con `Standard_D4s_v5` funcionó. `preflight` no puede anticiparlo.
- **Hubble con mucho tráfico:** en la ráfaga, su búfer de flujos perdió hasta 23.000 eventos/s. Afecta a quien lee los flujos (hubble-relay, el agente de KubeBolt), no a las métricas de Prometheus; las vistas de flujos de KubeBolt pueden mostrar menos tráfico del real en esos momentos.

**Comprobado sin clúster**

- 63 pruebas automáticas de la lógica (perfil de carga, plantillas, indicadores, análisis de carga, informe, informe de serie, diagramas, candado de contexto, consultas): `make test`.
- Manifiestos de la tienda, Prometheus, HPA, ScaledObject y Job validados contra los esquemas de Kubernetes 1.36, KEDA y Cilium.
- Valores de Helm cruzados contra los `values.yaml` de Cilium 1.20.5, KEDA 2.21.1, kube-state-metrics 9.0.1 y el agente de KubeBolt 1.4.10.
- Los cuatro diagramas, en tema claro y oscuro. Se generan desde `config/` y hoy muestran la configuración de la primera ejecución.

**Sin probar todavía**

- La variante con autoscaler de nodos en el pool `app` (`app_autoscaling_enabled`).
- El HPA por memoria o por `cpu+memory`: la calibración eligió CPU en los dos servicios.
- KEDA con un umbral más bajo o con un disparador de CPU además del de demanda.
- Otras regiones y familias de VM.
- El `fallback` de KEDA si Prometheus deja de responder (no está configurado).

## Licencia

[MIT](LICENSE) · CLM Cloud Solutions
