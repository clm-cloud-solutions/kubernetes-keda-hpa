# 2. Diseño del experimento

## La transacción

Una transacción es una compra en la tienda (AKS Store Demo 2.2.0). Recorre dos tramos:

```
k6 ──HTTP──▶ store-front ──HTTP──▶ order-service ──AMQP──▶ RabbitMQ ──▶ makeline-service ──▶ MongoDB
              (nginx)               SÍNCRONO                cola          ASÍNCRONO
                 │
                 └──HTTP──▶ product-service   (catálogo)
```

- **Tramo síncrono:** el cliente espera la respuesta. `order-service` recibe la orden y la publica en la cola. Aquí se miden latencia y errores.
- **Tramo asíncrono:** `makeline-service` consume la cola y guarda cada orden. Aquí se mide el atraso.

Solo se autoescalan `order-service` y `makeline-service`. `store-front`, `product-service`, RabbitMQ y MongoDB van con capacidad fija y holgada para que no sean el cuello de botella. La calibración comprueba que así sea.

Dónde corre cada pieza:

![Arquitectura: un clúster AKS con tres node pools. k6 corre en el pool loadgen; la tienda, en el pool app; Prometheus, KEDA y Hubble Relay, en el pool system. Cilium y el agente de KubeBolt corren en cada nodo.](img/arquitectura.svg)

El generador de carga tiene su propio nodo para que k6 no les quite CPU a los servicios que se miden, y la plataforma de medición va aparte por la misma razón.

Cada iteración de k6 hace dos peticiones: `GET /api/products` (mira el catálogo) y `POST /api/orders` (confirma la compra). El SLO se mide sobre la segunda.

## Variables

| Tipo | Variable |
|---|---|
| Independiente | La estrategia: HPA por recursos o KEDA por demanda |
| Controladas | Aplicación y versión, recursos por pod, réplicas mín/máx, `behavior`, perfil de carga, nodos (fijos), estado inicial |
| Dependientes | Los indicadores de la sección siguiente |

## Perfil de carga

Cinco fases, 20 minutos y 20 segundos en total. Los valores por defecto están en `config/experimento.env`; la calibración los redimensiona según lo que atiende un pod.

![Perfil de carga: 40 transacciones por segundo de base, rampa gradual hasta 240, meseta en 240, ráfaga de 600 y descenso a 40. Debajo, los pods ideales de order-service en cada fase: 2, de 2 a 4, 4, 10 y 2.](img/perfil-de-carga.svg)

El gráfico se genera desde `config/experimento.env` (`make diagrams`); la tabla describe los valores por defecto.

| Fase | Duración | Demanda | Qué pone a prueba |
|---|---|---|---|
| Base | 2 min | 40 tx/s | Punto de partida estable |
| Rampa gradual | 4 min | 40 → 240 tx/s | Seguimiento de un crecimiento previsible |
| Meseta | 4 min | 240 tx/s | Régimen: ¿convergen al mismo número de réplicas? |
| Ráfaga | 10 s de subida + 4 min | 600 tx/s | Reacción ante un salto de 2,5 veces |
| Descenso | 10 s de bajada + 6 min | 40 tx/s | Reducción de réplicas y drenaje de la cola |

Con `r` = órdenes por segundo por pod en el punto de operación, el perfil se dimensiona así: base ≈ 0,67·r (los dos pods mínimos a un tercio de su punto), meseta = 4·r y ráfaga = 10·r. La ráfaga pide 10 pods de un máximo de 15, para que ninguna estrategia choque con el techo.

k6 usa el executor `ramping-arrival-rate`: inicia las transacciones a la tasa indicada sin esperar respuestas anteriores. Es lo que garantiza que las dos corridas reciban la misma demanda. Con un modelo cerrado (usuarios virtuales fijos), un sistema lento recibiría menos peticiones y saldría favorecido.

## Indicadores

Todo sale de las series exportadas a `results/<corrida>/series.json`. Las definiciones están en `scripts/report/kpis.mjs`.

### Lo que vio el cliente (medido por k6)

| Indicador | Definición |
|---|---|
| Transacciones buenas | Órdenes que respondieron 2xx en ≤ `SLO_LATENCY_MS` (500 ms), sobre el total |
| Transacciones que no cumplieron | Total menos buenas: errores, timeouts y respuestas lentas |
| Tasa de error | Respuestas no 2xx, fallos de red y timeouts (`REQUEST_TIMEOUT`, 5 s) |
| Tiempo con el SLO incumplido | Segundos en que la fracción de buenas, en ventana móvil de 20 s, estuvo bajo `SLO_TARGET` (99 %) |
| p50 / p95 / p99 por fase | Percentiles de la latencia del `POST`, calculados por k6 con todas las muestras de la fase |

Se usa "transacciones buenas" como indicador principal y no solo el p95, porque es exacto (se cuenta, no se estima) y se puede sumar por fase.

### Agilidad

Para la rampa y para la ráfaga, contando desde el inicio de la fase:

| Indicador | Definición |
|---|---|
| Decide escalar | Primer aumento de `spec.replicas` del Deployment |
| Primer pod nuevo listo | Primer aumento de réplicas Ready |
| Capacidad suficiente | Réplicas Ready ≥ las ideales para la demanda de la fase, sostenido 10 s |
| El cliente vuelve al SLO | Desde que la fracción de buenas cae bajo el objetivo hasta que vuelve y se mantiene 30 s |

Las **réplicas ideales** son `techo(demanda / capacidad por pod)`, acotadas por el mínimo y el máximo. Es la misma vara para las dos estrategias.

### Eficiencia y estabilidad

| Indicador | Definición |
|---|---|
| Réplicas·minuto | Integral de las réplicas Ready a lo largo de la prueba. Es el indicador de costo |
| Diferencia contra el ideal | Réplicas·minuto reales frente a las ideales. Positivo: sobró capacidad |
| Tiempo con menos réplicas de las necesarias | Segundos con réplicas Ready por debajo de las ideales |
| Oscilaciones | Cambios de dirección de `spec.replicas`. Uno es lo sano: sube y luego baja |
| Vuelve al mínimo | Desde el inicio del descenso hasta llegar a las réplicas mínimas |
| Uso de CPU y memoria por pod | Media sobre el request |

### Tramo asíncrono

| Indicador | Definición |
|---|---|
| Cola máxima | Máximo de mensajes esperando |
| Atraso acumulado | Integral de la cola (mensajes·minuto). Resume cuánto y por cuánto tiempo hubo espera |
| La cola se vacía | Desde el inicio del descenso hasta bajar de 50 mensajes y mantenerse 15 s |

### Arranque de pods

Mediana y máximo del tiempo entre que un pod se crea y queda Ready, para los pods nacidos durante la prueba. No depende de la estrategia, pero acota cuánto puede mejorar cualquiera de las dos.

## Procedimiento de cada corrida

`make run-hpa` y `make run-keda` hacen exactamente lo mismo, salvo el manifiesto que aplican. Es la etapa 3 del recorrido completo:

![Qué hace el laboratorio en cuatro etapas: preparar el clúster, validar y analizar la carga, comparar (estado inicial, aplicar HPA o KEDA, asentar, carga con k6, exportar, limpiar) y leer el informe.](img/flujo.svg)

1. **Estado inicial.** Quita cualquier HPA o ScaledObject, deja las réplicas mínimas, recrea los pods, vacía la cola y la colección de órdenes.
2. **Estrategia.** Aplica el manifiesto y espera a que los HPA reciban su métrica.
3. **Asentamiento.** 90 s sin carga (`SETTLE_SECONDS`).
4. **Carga.** Lanza el Job de k6 en el pool `loadgen` y registra el estado de los HPA cada 15 s.
5. **Exportación.** Guarda las series de Prometheus (cada 5 s), los eventos, los pods y el detalle de los HPA.
6. **Limpieza.** Quita la estrategia y el Job.

## Calidad de los datos

El informe revisa y avisa si:

- las dos corridas recibieron demandas distintas (más de 2 % de diferencia);
- k6 descartó iteraciones por falta de usuarios virtuales (la demanda real fue menor a la planeada);
- Hubble perdió eventos (las métricas L7, y con ellas la señal de KEDA, estarían subestimadas);
- algún servicio llegó a su máximo de réplicas (a partir de ahí manda el techo, no la estrategia);
- faltan series.

## Amenazas a la validez

| Amenaza | Qué se hace |
|---|---|
| **Una corrida no es una medición.** La nube tiene ruido: vecinos, red, planificación | Repetir al menos 3 veces cada estrategia, alternando el orden (HPA, KEDA, KEDA, HPA…). El informe compara un par; mira si las conclusiones se sostienen entre pares |
| **El arranque de pods domina.** Si un pod tarda mucho en estar listo, tapa la diferencia entre señales | Imágenes ya descargadas tras la primera corrida, sonda de arranque ágil, y el tiempo de arranque se informa aparte |
| **Umbrales mal calibrados.** Un KEDA más holgado que el HPA gana por tener más pods | Mismo punto de operación derivado de la calibración; el informe muestra réplicas·minuto junto a la calidad |
| **Cuello de botella en otro lado.** RabbitMQ, MongoDB o store-front saturados | Recursos holgados y verificación en la calibración |
| **El proxy L7 añade latencia** | Aplica igual en los dos escenarios |
| **Nodos sin margen.** Pods Pending por falta de CPU | Pool `app` fijo de 3 nodos (12 vCPU) frente a un máximo de unos 4 vCPU pedidos por los pods autoescalados (más 1,5 de los 6 pods de store-front). Revisa los eventos si ves pods Pending |
| **Un solo perfil de carga.** Otra forma de ráfaga puede dar otro resultado | El perfil es configurable; documenta cuál usaste junto al resultado |
| **Aplicación de demostración.** El costo por orden es bajo y homogéneo | Sirve para comparar señales; no extrapola a cualquier servicio |

## Qué no mide este experimento

- Escalado de nodos (queda como variante).
- Escalado a cero.
- Comportamiento ante fallos de la fuente de métricas.
- Costo en dinero: se mide en réplicas·minuto, que es proporcional mientras los pods sean iguales.
