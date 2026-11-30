# HPA vs KEDA — LÉEME

Laboratorio para comparar dos estrategias de autoescalado frente a la misma carga de transacciones de un eCommerce, sobre AKS con Cilium + Hubble, observado con KubeBolt.

- **Escenario A — HPA nativo:** escala según el uso de recursos de los pods (CPU, memoria o ambas, según lo que diga el análisis de carga de cada microservicio).
- **Escenario B — KEDA:** escala según la demanda (órdenes por segundo que llegan, medidas por Hubble, y profundidad de la cola).

Todo lo demás es idéntico en los dos escenarios: la tienda, los recursos de cada pod, las réplicas mínimas y máximas, la política de escalado (`behavior`) y la carga. Lo único que cambia es la señal.

![Las dos señales que se comparan: el HPA mide el uso de CPU o memoria de los pods; KEDA mide las órdenes que llegan y la cola. En ambos decide el mismo controlador HPA.](docs/img/senales.svg)

Versión 1.4.1 · ver [CHANGELOG.md](CHANGELOG.md)

## Qué necesitas

- `az`, `terraform` (≥ 1.9), `kubectl`, `helm` y `node` (≥ 20) en tu equipo. No se instala nada más: los scripts no tienen dependencias.
- Una suscripción de Azure con cuota para 24 vCPU (6 nodos `Standard_D4as_v5`). `make preflight` lo revisa.
- Un token de ingesta de KubeBolt Cloud (para `make agent`).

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

# 4. El experimento (≈ 25 min cada corrida)
make run-hpa
make run-keda
make report         # results/comparacion-<fecha>/informe.html

# 5. Al terminar
make infra-down     # borra todo lo de Azure; results/ queda en tu disco
```

`make` sin argumentos lista todos los comandos. `make status` muestra el estado y `make clean` deja la tienda sin autoscaler ni pruebas en curso.

Cada objetivo de `make` tiene su equivalente en npm (`npm run preflight`, `npm run run-hpa`, `npm run report`…), y los dos llaman a `node scripts/lab.mjs <comando>`. Los argumentos extra van en `ARGS`: `make infra-up ARGS=--yes`, `make check ARGS="--minutes 30"`.

**Candado de contexto.** `make infra-up` anota en `config/cluster.env` el clúster que creó Terraform. Los comandos que tocan el clúster (`platform`, `app`, `agent`, `smoke`, `check`, `calibrate`, `run-*`, `status`, `clean`) se niegan a correr si kubectl apunta a otro, y fijan ese contexto en cada llamada a kubectl y a Helm, así que cambiar de contexto en otra terminal a mitad de una corrida no desvía nada. El candado cubre al CLI: los `kubectl` que escribas a mano siguen yendo al contexto que tengas activo.

**Si lo ejecutas con un agente de Claude Code:** [CLAUDE.md](CLAUDE.md) le da el contexto, el orden de trabajo y las reglas (qué necesita tu aprobación, qué no se toca entre corridas, cómo registrar los arreglos). Son instrucciones, no un candado: lo que crea o borra recursos de Azure apruébalo tú en cada caso.

## El paso que no conviene saltarse: `make calibrate`

Los umbrales de `config/experimento.env` marcados como `ESTIMADO` son un punto de partida razonado, no una medición. La calibración corre una escalera de carga con réplicas fijas y sin autoscaler, y responde dos preguntas por microservicio:

1. **¿Qué métrica darle al HPA?** Mide cómo se mueven CPU y memoria con la carga (pendiente, R², cuál llega antes a su límite y si la memoria se libera cuando la carga baja) y recomienda `cpu`, `memory` o `cpu+memory`, con la evidencia.
2. **¿Cuánto atiende un pod en ese punto de operación?** Con eso fija el umbral de KEDA y el tamaño del perfil de carga, para que las dos estrategias tengan el mismo objetivo en régimen y la comparación sea pareja.

Deja el detalle en `results/cal-<fecha>/analisis-de-carga.md` y las sugerencias en `config/experimento.sugerido.env`. No aplica nada por su cuenta: tú decides.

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

`node scripts/lab.mjs report serie` (o `npm run report-serie`) responde la otra pregunta: si la conclusión se repite. Junta todas las corridas HPA y KEDA de `results/` en orden cronológico, las agrupa en pares consecutivos (por eso el orden alternado HPA, KEDA, KEDA, HPA…) y marca cada indicador como «se sostiene» solo si el mismo ganador se repite en todos los pares válidos, con al menos tres. Los pares con avisos de calidad de datos se muestran atenuados y no cuentan. Para dejar fuera una corrida, crea `results/<id>/EXCLUIDA` con el motivo dentro; también puedes indicar los ids en orden: `report serie <id1> <id2> …`. Genera `results/serie-<fecha>/informe.html` con la tabla de consistencia, un gráfico de puntos por indicador (HPA y KEDA en cada par) y todas las corridas superpuestas en el tiempo.

## Costo y limpieza

Con los tamaños por defecto el laboratorio ronda entre 1 y 1,5 USD por hora (seis VM de 4 vCPU a precio de lista; confírmalo en la calculadora de Azure para tu región). Una sesión completa, con tres repeticiones por estrategia, lleva unas cuatro horas. `make infra-down` elimina el grupo de recursos completo.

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

Los diagramas viven en `docs/img/`: [arquitectura](docs/img/arquitectura.svg), [las dos señales](docs/img/senales.svg), [qué hace el laboratorio](docs/img/flujo.svg) y [perfil de carga](docs/img/perfil-de-carga.svg). Se generan con `make diagrams` a partir de `config/`, así que muestran tus versiones, réplicas y perfil. Si adoptas los valores de la calibración, vuelve a generarlos. En `docs/img/png/` está cada uno en PNG (1.920 px de ancho, fondo claro), para usarlos fuera de GitHub.

## Estado de la verificación

El proyecto se escribió sin acceso a un clúster y su primera ejecución real fue el 30 de noviembre de 2026 en AKS (`spaincentral`). Conviene saber qué está comprobado y qué no:

**Comprobado**

- **En AKS (30-nov-2026):** `preflight`, `infra-up` (Terraform con `azurerm` 5.15.0; Kubernetes 1.36.5), `platform`, `app`, `agent` y `smoke` funcionaron. El candado de contexto registró `aks-hpa-vs-keda` con el kubeconfig real. Todas las series obligatorias llegaron a Prometheus y las órdenes que ve Hubble coinciden con las que envía k6.
- **Serie completa en AKS (30-nov-2026):** `calibrate` (3 veces, la última con escalones hasta 440 tx/s), 6 corridas válidas en 3 pares, `report` y `report serie`. Hubo que corregir cinco errores de medición y reforzar el arnés (detalle en el CHANGELOG 1.3.1 y en `docs/bitacora.md`).
- **Techo de la tienda:** con un solo RabbitMQ y store-front fijo, la tienda no pasa de ~1.000–1.100 órdenes/s, tenga order-service 5 o 7 pods. Una ráfaga por encima de eso mide el techo, no al autoscaler.
- **Equivalencia de umbrales:** el umbral de KEDA calibrado con 2 pods (60 % de CPU) resultó ~66–70 % de CPU en las corridas, con más pods. Conviene calibrar con un número de pods parecido al de la meseta.
- **Capacidad de la región:** con `Standard_D4as_v5`, `infra-up` falló con `AllocationFailed` en `spaincentral` aunque había cuota; `preflight` no puede verlo porque revisa cuota y restricciones, no la capacidad del momento. Con `Standard_D4s_v5` funcionó.
- 62 pruebas automáticas de la lógica (perfil de carga, plantillas, indicadores, análisis de carga, informe, informe de serie, diagramas, candado de contexto, consultas): `make test`.
- Manifiestos de la tienda, Prometheus, HPA, ScaledObject y Job validados contra los esquemas de Kubernetes 1.36, KEDA y Cilium.
- Argumentos de Terraform cruzados uno a uno contra el esquema del proveedor `azurerm` 5.14.0.
- Valores de Helm cruzados contra los `values.yaml` de Cilium 1.20.5, KEDA 2.21.1, kube-state-metrics 9.0.1 y el agente de KubeBolt 1.4.10.
- El flujo completo del CLI (preparar, aplicar estrategia, lanzar, exportar, informar) ensayado contra un `kubectl` y un Prometheus simulados.
- Los cuatro diagramas, renderizados y revisados en tema claro y oscuro. Describen el diseño del laboratorio, no una ejecución real.
- El candado de contexto, ensayado con `kubectl`, Helm, Terraform y `az` simulados: sin registro, kubectl en otro contexto, mismo nombre con otro servidor y contexto correcto (ahí, todas las llamadas llevan el contexto fijado).

**No comprobado (lo confirma la primera ejecución real)**

- Las series que solo aparecen con autoscaler (`hpa_desired`, `keda_metric_value`, `keda_scaler_errors`) y las de fallos de k6: el smoke corre sin autoscaler y sin errores, así que llegaron vacías, como se esperaba.
- Las capacidades por pod son estimaciones hasta que corras `make calibrate`.
