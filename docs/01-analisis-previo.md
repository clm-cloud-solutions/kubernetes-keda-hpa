# 1. Análisis previo de las dos estrategias

Antes de lanzar carga conviene tener claro qué se está comparando, porque de eso dependen los ajustes. Este documento explica cómo decide cada estrategia, qué perillas tiene y cómo se dejan parejas.

## 1. Qué se compara de verdad

KEDA no reemplaza al HPA: lo alimenta. Cada `ScaledObject` crea un HPA (`keda-hpa-<nombre>`) y KEDA le sirve una métrica externa. Con réplicas mínimas mayores que cero, quien decide cuántos pods hay es el mismo controlador HPA de Kubernetes en los dos escenarios, con el mismo ciclo de 15 segundos y la misma fórmula.

Por eso "HPA vs KEDA" es, en rigor, una comparación de **señales**:

![Camino de cada señal. Escenario A: uso de CPU o memoria de los pods, kubelet, metrics-server, HPA. Escenario B: órdenes que llegan medidas por Cilium y Hubble, más la cola de RabbitMQ, hacia KEDA y de ahí al mismo HPA.](img/senales.svg)

| | Escenario A — HPA | Escenario B — KEDA |
|---|---|---|
| Pregunta que responde la señal | ¿Cuánto están consumiendo mis pods? | ¿Cuánto trabajo está llegando? |
| order-service (síncrono) | CPU y/o memoria del contenedor | Órdenes por segundo que llegan (Hubble) |
| makeline-service (asíncrono) | CPU y/o memoria del contenedor | Ritmo de entrada de órdenes (Hubble) y mensajes en cola (RabbitMQ) |
| Naturaleza | Efecto de la carga | Causa de la carga |

Lo que KEDA aporta por sí mismo, y que este experimento no usa para no desnivelar la comparación, es escalar a cero y un catálogo amplio de fuentes de eventos.

## 2. Cómo llega cada señal al autoscaler

El controlador HPA consulta cada 15 s. La diferencia está en qué tan fresco y qué tan fiel es lo que encuentra.

| Tramo | HPA por recursos | KEDA por llegadas HTTP | KEDA por cola |
|---|---|---|---|
| Dónde nace el dato | cAdvisor en el kubelet | Proxy L7 de Cilium, al entrar la petición al pod | RabbitMQ (API de gestión) |
| Quién lo recoge | metrics-server, por muestreo periódico (típicamente cada 15 s; en AKS lo administra la plataforma) | Prometheus raspa a Hubble cada 5 s | KEDA consulta a RabbitMQ en cada ciclo del HPA |
| Qué se calcula | Uso promedio en una ventana, dividido por el request | `rate()` sobre 20 s de llegadas | Mensajes en cola (pendientes más sin confirmar) |
| Retraso esperable | Decenas de segundos (ventana de CPU + muestreo + ciclo) | Unos 10 a 25 s (scrape + ventana + ciclo) | Unos pocos segundos más el ciclo |

Los retrasos de la última fila son órdenes de magnitud razonados, no mediciones. El experimento los mide: `hpa-linea-de-tiempo.txt` y las series `hpa_desired` y `keda_metric_value` muestran cuándo cambió cada cosa.

Hay un detalle del HPA por CPU que pesa al escalar: mientras un pod arranca, sus muestras de CPU se descartan hasta que está Ready (y durante la ventana de inicialización solo cuentan las tomadas después de ese momento). Es una protección razonable contra el salto de CPU del arranque, pero hace que la segunda ronda de escalado llegue más tarde.

## 3. La fórmula y lo que implica

El HPA calcula:

```
réplicas deseadas = techo( réplicas actuales × valor actual / objetivo )
```

Con una métrica de tipo `AverageValue` (la que usan los disparadores de KEDA aquí), equivale a:

```
réplicas deseadas = techo( valor total / umbral por pod )
```

Dos consecuencias que explican casi todo lo que se espera ver:

**La señal de recursos se satura; la de demanda no.** En este laboratorio los pods tienen `request = limit` de CPU, así que la utilización no puede pasar de 100 %. Con un objetivo de 60 %, lo máximo que el HPA puede pedir en un ciclo es 100/60 = 1,67 veces las réplicas actuales, sea cual sea el exceso real de demanda. Si la carga se triplica de golpe, la CPU dice "estoy al tope" pero no puede decir "necesito el triple". Las llegadas por segundo y la profundidad de la cola no tienen techo: si llegan 600 órdenes por segundo y cada pod atiende 60, la cuenta da 10 réplicas en el primer cálculo.

**Importa qué mide exactamente la señal de demanda.** Un contador de peticiones *respondidas* también se satura: cuando el servicio no da abasto, las respuestas por segundo se estancan en su capacidad. Por eso el disparador usa `hubble_http_requests_total` de la métrica `http` de Hubble, que cuenta la petición cuando llega al proxy del pod, antes de que la aplicación la atienda. La métrica `httpV2`, más nueva, solo cuenta al responder y no serviría para esto (detalle en [04-decisiones.md](04-decisiones.md)).

En ambos casos el HPA aplica su tolerancia global del 10 %: no actúa si el valor está a menos de eso del objetivo.

## 4. Las perillas de cada estrategia

Todas están en `config/experimento.env`.

### Escenario A — HPA

| Variable | Qué controla | Criterio |
|---|---|---|
| `HPA_ORDER_METRIC`, `HPA_MAKELINE_METRIC` | `cpu`, `memory` o `cpu+memory` | Lo decide el análisis de carga (sección 5) |
| `HPA_*_CPU_TARGET` | % del request de CPU | 60 % deja margen para absorber el retraso de la señal. Más alto es más barato y más frágil |
| `HPA_*_MEMORY_TARGET` | % del request de memoria | 70 %: la memoria no se "exprime" como la CPU; pasarse termina en OOMKill |

El HPA se genera con métricas `ContainerResource`, que miden solo el contenedor de la aplicación. Con dos métricas, calcula las réplicas para cada una y se queda con la mayor.

### Escenario B — KEDA

| Variable | Qué controla | Criterio |
|---|---|---|
| `KEDA_ORDER_RPS_PER_POD` | Órdenes/s por pod | El ritmo al que un pod alcanza el objetivo del HPA (lo da la calibración) |
| `KEDA_ORDER_RATE_WINDOW` | Ventana del `rate()` | 20 s con scrape de 5 s. Más corta reacciona antes y es más ruidosa |
| `KEDA_MAKELINE_RATE_PER_POD` | Mensajes/s por pod (disparador `ritmo-entrada`) | Igual criterio: ritmo por pod en el punto de operación |
| `KEDA_MAKELINE_QUEUE_PER_POD` | Mensajes en cola por pod (disparador `atraso-cola`, modo `QueueLength`) | Unos 5 s de trabajo de un pod |

makeline-service lleva dos disparadores a propósito. Con solo la profundidad de la cola, una cola vacía manda a mínimos aunque sigan llegando mensajes: la cola crece, se escala, se vacía y vuelta a empezar. El disparador de ritmo sostiene la capacidad que pide la entrada de órdenes y el de la cola añade réplicas cuando hay atraso que drenar. El HPA toma el mayor de los dos.

El ritmo se mide con la misma serie de Hubble que usa order-service (las órdenes que llegan son las que se van a publicar). El scaler de RabbitMQ tiene un modo `MessageRate` pensado para esto, pero lee las tasas de publicación de la API de gestión, y no está comprobado que RabbitMQ 4 las registre para clientes AMQP 1.0, que es el protocolo de esta tienda. La profundidad de la cola sí es una propiedad de la cola, independiente del protocolo. Si quieres probar `MessageRate`, es cambiar un disparador en `autoscaling/keda/keda.yaml`; la serie `keda_metric_value` te dirá si devuelve algo distinto de cero.

### Comunes a los dos

| Variable | Valor | Por qué |
|---|---|---|
| `*_MIN_REPLICAS`, `*_MAX_REPLICAS` | 2–15 y 1–10 | Mismo piso y mismo techo |
| `SCALE_UP_*` | Sin estabilización; hasta duplicar o sumar 4 pods cada 15 s | Son los valores por defecto de Kubernetes, puestos de forma explícita |
| `SCALE_DOWN_*` | Estabilización de 120 s; como mucho la mitad por minuto | El valor por defecto (300 s) no dejaría ver la reducción dentro de la prueba |

## 5. CPU o memoria para el HPA: lo decide el análisis de carga

No se asume que la CPU sea la métrica correcta. `make calibrate` aplica una escalera de carga con réplicas fijas y sin autoscaler, y para cada microservicio mide CPU y memoria por pod en cada escalón. Un recurso sirve como señal cuando cumple tres condiciones:

1. **Explica la carga.** R² ≥ 0,8 en el ajuste lineal entre el recurso y el trabajo por pod.
2. **Se mueve de verdad.** Al menos 20 puntos de utilización entre el primer escalón y el codo. Un recurso que pasa de 40 % a 45 % no distingue una carga ligera de una pesada.
3. **Si es memoria, se libera.** Al volver a la carga inicial debe devolver al menos la mitad de lo que creció. Un runtime con recolector de basura suele quedarse con la memoria; como señal, eso significa que el HPA sube y nunca baja.

Si sirven los dos recursos, gana el que llega antes a su límite, que es el que de verdad restringe al servicio; si quedan a menos de 15 puntos, se sugieren ambos. Si no sirve ninguno, queda CPU por defecto con una advertencia: es el caso en que una señal de demanda tiene más que aportar, y vale la pena dejarlo anotado como hallazgo.

Los umbrales están en `scripts/report/calibration.mjs` (`RULES`). Son discutibles, y el informe de calibración trae la tabla completa para decidir distinto.

Dos cuidados si el análisis apunta a memoria:

- El objetivo es un porcentaje del **request** de memoria. Revisa que el request refleje el uso real del servicio; con un request muy bajo el HPA escalaría en reposo.
- Un HPA por memoria no protege del OOMKill: si un pod se acerca a su límite, añadir réplicas reparte la carga futura pero no le quita memoria a ese pod.

## 6. Cómo se dejan parejas

Una comparación entre un HPA al 60 % de CPU y un KEDA con un umbral elegido a ojo solo mediría quién quedó más holgado. Para que la diferencia sea atribuible a la señal:

- **Mismo punto de operación en régimen.** La calibración calcula cuántas órdenes por segundo atiende un pod cuando está justo en el objetivo del HPA, y ese número es el umbral de KEDA. Con demanda estable, las dos estrategias deberían converger al mismo número de réplicas.
- **Mismos pods.** Mismos requests y límites, mismas sondas, mismo `preStop`.
- **Misma política de escalado.** Idéntico `behavior` en el HPA y en el `ScaledObject`. Hay una prueba automática que lo verifica.
- **Misma demanda.** k6 usa un modelo abierto: inicia un número fijo de transacciones por segundo sin esperar a que el sistema responda. El informe avisa si las dos corridas recibieron cargas distintas.
- **Mismo punto de partida.** Antes de cada corrida se quitan los autoscalers, se recrean los pods y se vacían la cola y la base de datos.

## 7. Hipótesis a contrastar

Son predicciones del análisis anterior. El experimento existe para confirmarlas o desmentirlas.

1. **En la rampa gradual las dos estrategias se comportan de forma parecida.** La demanda crece más despacio que el retraso de cualquiera de las señales.
2. **En la ráfaga KEDA alcanza la capacidad necesaria antes.** El HPA por recursos necesita al menos dos rondas por el tope de 1,67 veces por ciclo; KEDA puede pedir el total en la primera, limitado solo por el `behavior`.
3. **Esa diferencia se traduce en menos transacciones fuera del SLO durante la ráfaga,** y no en un p95 mejor en régimen.
4. **En el tramo asíncrono la diferencia depende de la naturaleza del consumidor.** Si makeline-service está limitado por CPU, el HPA lo sigue con el mismo retraso que en el tramo síncrono. Si estuviera limitado por esperas de E/S, la CPU no reflejaría el atraso y la cola crecería sin que el HPA reaccione.
5. **El costo en réplicas·minuto es similar.** Con el mismo punto de operación, la ventaja de una señal más rápida debería verse en calidad, no en gasto.
6. **Al reducir, no hay diferencia relevante.** La estabilización de 120 s domina en los dos casos.

Si la hipótesis 2 no se cumple, lo primero a revisar es el tiempo de arranque de los pods: si un pod tarda 30 s en estar listo, esa espera es la misma para las dos estrategias y puede tapar la diferencia entre señales.

## 8. Variantes para una segunda ronda

- **`limit` de CPU mayor que el `request`.** La utilización puede superar 100 % y el HPA ve más allá del tope; a cambio, la capacidad por pod depende de la CPU libre del nodo.
- **Objetivos más ajustados** (HPA al 75 %, umbral de KEDA equivalente): menos costo, menos margen.
- **Ventana de `rate()` más corta** en KEDA (10 s).
- **Escalar a cero** makeline-service con KEDA (`minReplicaCount: 0`), que el HPA no puede hacer. Mide ahorro en reposo contra el tiempo de arranque en frío.
- **Autoescalado de nodos** (`app_autoscaling_enabled = true` en Terraform). Añade minutos de aprovisionamiento a cualquier estrategia.
- **`fallback` de KEDA**: qué pasa si Prometheus no responde en mitad de una ráfaga. En esta versión no está configurado para no mezclar variables; en producción conviene tenerlo.
