# MercadoLibre — Stock central sincronizado entre cuentas (Plan 2 de 2)

> Estado: **plan, sin código**. Rama sugerida: `feature/ml-stock-central`.
> **Depende de** [mercadolibre-cuentas.md](mercadolibre-cuentas.md): cuentas conectadas, cliente ML
> con refresh/lock, webhook receptor, jobs con lease, sección `mercadolibre`.

## Context

Hoy cada cuenta de ML maneja su propio stock. Si el mismo producto está publicado en varias
cuentas, una venta en la cuenta A no baja el stock en B y C → sobreventa o carga manual.

Objetivo:

1. Un **stock central** (depósito propio) por producto/SKU como **única fuente de verdad**.
2. Cada publicación de cada cuenta conectada **refleja** ese stock: cualquier movimiento (venta,
   cancelación, ajuste, ingreso de mercadería) se propaga al resto de las cuentas.
3. **Envíos a Full**: lo que se manda a un depósito de ML **sale del stock central** y pasa a ser
   **stock Full de esa cuenta** (que ML administra y no se puede editar por API).

## Conceptos clave de la API de ML (verificados en la doc)

- **User Products (UP) + stock distribuido**: el stock vive en el UP, no en el item.
  `GET /user-products/{id}/stock` devuelve `locations[]` con `type` + `quantity`:
  - `selling_address` → depósito propio del vendedor (Flex, Cross Docking, drop-off). **Editable.**
  - `meli_facility` → stock en Full. **No editable por API**; lo mueve ML (ingresos, ventas, retiros).
  - `seller_warehouse` → multi-origen (varios depósitos propios). Fuera de v1.
  - Un UP puede tener `selling_address` + `meli_facility` a la vez (coexistencia Full + Flex).
- **Concurrencia**: los updates llevan header `x-version`; si no es la última → **409** y hay que
  releer. Esto nos da lock optimista del lado de ML.
- Venta por Full descuenta del stock Full; venta por Flex/Cross Docking descuenta del local.
- **Operaciones de Full**: `GET /stock/fulfillment/operations/search` (filtros `seller_id`,
  `inventory_id`, fechas — máx 60 días por consulta; `type` p.ej. `inbound_reception`,
  `sale_confirmation`) + notificaciones del tópico de stock fulfillment.
- Publicaciones viejas sin UP: stock por `available_quantity` en `PUT /items/{id}` (y por variación).
  Hay que soportar ambos caminos mientras ML termina la migración.

> A validar en la Fase 0: nombres exactos de tópicos para MLA, si el alta de envíos a Full
> (inbound) es posible por API en Argentina o solo desde el panel de ML, y los requisitos del
> header de versión en cada endpoint.

## Modelo conceptual

```
            ┌──────────────── Stock central (depósito propio) ────────────────┐
            │  SKU "CATAN-BASE"   onHand = 12   reserved = 0   buffer = 1      │
            └───────┬───────────────────┬───────────────────┬─────────────────┘
          publica 11│          publica 11│                   │  envío a Full −5
                    ▼                   ▼                   ▼
            Cuenta A (Flex)     Cuenta B (Cross)    Cuenta C  meli_facility (Full) = 5  ← lo maneja ML
            selling_address     selling_address               selling_address = 11 (si coexiste)
```

- **Stock central** = solo lo que está físicamente en el depósito propio.
- **Stock Full** = por cuenta, **espejo de solo lectura** de lo que informa ML.
- Lo publicable en `selling_address` de cada publicación vinculada =
  `max(0, onHand − reserved − buffer_del_vínculo)`.

## Modelo de datos

```js
// StockItem — el producto central
{ sku: { unique }, title, image, barcode?, onHand: Number, reserved: Number,
  lowStockThreshold?, archived: Boolean, version: Number }

// StockMovement — libro mayor APPEND-ONLY (fuente de verdad auditable)
{ stockItem, delta: Number,               // −2 venta, +10 ingreso, −5 envío a Full
  type: 'sale'|'sale_cancel'|'return'|'adjustment'|'purchase'|'full_inbound'|'full_inbound_diff'|'initial_count',
  source: { kind: 'ml_order'|'ml_full_op'|'manual'|'full_shipment', account?, externalId },
  idempotencyKey: { unique },              // ej. "ml_order:<orderId>:<itemId>:<variationId>"
  balanceAfter: Number, createdBy?, note?, createdAt }

// StockLink — vínculo SKU central ↔ publicación de una cuenta
{ stockItem, account: MlAccount, itemId, variationId?, userProductId?,
  mode: 'synced'|'paused'|'full_only',     // full_only = no se le empuja stock local
  buffer: Number,                          // margen de seguridad anti-sobreventa
  lastPushed: { qty, version, at }, lastSeen: { qty, at }, lastError? }
  // unique (account, itemId, variationId)

// FullStock — espejo de stock Full por cuenta (solo lectura, lo escribe el sync)
{ account, stockItem?, inventoryId, userProductId?, available, notAvailable: Mixed, updatedAt }

// FullShipment — envío a Full gestionado desde la app
{ account, mlInboundId?, status: 'draft'|'dispatched'|'partially_received'|'received'|'cancelled',
  lines: [{ stockItem, inventoryId, qtySent, qtyReceived }], dispatchedAt, receivedAt, createdBy }

// MlNotification — cola persistente de webhooks (creada en el Plan 1)
{ topic, resource, userId, applicationId, attempts, receivedAt,
  status: 'pending'|'processing'|'done'|'ignored'|'failed', error?, dedupeKey: { unique } }
```

**Invariante**: `StockItem.onHand === Σ StockMovement.delta` del item. Cada movimiento se escribe
en una transacción Mongo (insert movimiento + `$inc` de `onHand` + `version`); el `idempotencyKey`
único hace que reprocesar una notificación sea inofensivo. Requiere replica set (Atlas lo es; en
tests `MongoMemoryReplSet`).

## Flujos

### A. Venta en una cuenta (stock local)

1. Llega notificación `orders_v2` → se encola en `MlNotification` (respuesta 200 inmediata).
2. Worker relee `GET /orders/{id}` con el token de esa cuenta.
3. Por cada línea con `StockLink` y con logística **no Full** (Flex / Cross Docking / drop-off):
   movimiento `sale` `−qty` con `idempotencyKey = ml_order:<orderId>:<itemId>:<variationId>`.
   ML ya bajó el stock de **esa** publicación; nosotros bajamos el central.
4. **Propagación**: se recalcula lo publicable y se encola un `push` para **todos los demás
   vínculos** del SKU (en todas las cuentas, y otras publicaciones de la misma cuenta).
5. Venta **por Full** (`logistic_type = fulfillment`): **no toca el central**. Solo refresca
   `FullStock` de esa cuenta y queda registrada para reportes.

¿Cuándo descontar? Al recibir la orden con estado `paid` (o `confirmed`, a definir en Fase 0).
ML ya reserva el stock al momento de la compra, así que no hace falta esperar al envío.

### B. Cancelación / devolución

- Orden `cancelled` antes del despacho → `sale_cancel` `+qty` (misma clave base + `:cancel`) y
  propagación.
- Devolución (claims/returns) → **no automática en v1**: aparece en una bandeja "Devoluciones por
  revisar" y el admin decide si reingresa (`return +qty`) o va a merma. Un producto devuelto no
  siempre es revendible.

### C. Push de stock a ML (`server/services/ml/stockPush.js`)

- Publicación con UP: `GET /user-products/{id}/stock` → tomar `x-version` → `PUT` sobre la
  ubicación `selling_address` con la cantidad nueva. En **409** → releer y reintentar (máx 3).
- Publicación legacy: `PUT /items/{id}` (`available_quantity`, o por variación).
- Guardar `lastPushed`. **Anti-eco**: nuestro propio PUT dispara notificaciones `items`/stock;
  si la cantidad notificada coincide con `lastPushed.qty`, se ignora.
- Cantidad 0 → ML pausa la publicación sola; al volver a haber stock se reactiva (verificar en
  Fase 0 si hay que reactivar a mano con `status: active`).
- Push **coalescente por SKU**: si llegan 5 ventas seguidas, se empuja una vez el valor final.

### D. Envío a Full

1. Admin arma un `FullShipment` (cuenta destino + líneas SKU/cantidad) en la app.
2. **Despachar** → por cada línea, movimiento `full_inbound` `−qtySent` en el central y
   propagación al resto de las cuentas (esa mercadería ya no está en el depósito propio).
   El envío en ML se crea en el panel de ML (o por API si la Fase 0 confirma que existe para MLA)
   y se guarda su `mlInboundId`.
3. **Recepción**: el worker escucha las operaciones `inbound_reception` (notificación + polling de
   `/stock/fulfillment/operations/search` como red de seguridad) y completa `qtyReceived`.
4. **Diferencias**: si ML recibió menos que lo enviado → alerta + el admin decide: reclamo,
   pérdida (`full_inbound_diff`, no vuelve al central) o vuelve al depósito (`+qty`).
5. **Retiro de Full** hacia el depósito propio (operación inversa) → `+qty` al central cuando se
   confirma la recepción física. Fase posterior.

### E. Movimientos manuales

- Ingreso de mercadería (`purchase`), ajuste por conteo (`adjustment`, con nota obligatoria),
  conteo inicial (`initial_count`). Todos generan movimiento + propagación.

## Robustez

- **Sobreventa por carrera**: dos cuentas venden la última unidad en el mismo segundo — inevitable
  con stock compartido entre plataformas que no se coordinan. Mitigación: `buffer` por vínculo
  (ej. publicar `onHand − 1` en cuentas secundarias), propagación rápida (objetivo < 1 min),
  alerta cuando `onHand < 0` con la lista de órdenes involucradas para resolver a mano.
- **Notificaciones perdidas** (ML reintenta poco y no garantiza entrega): job de **reconciliación**
  cada 15–30 min que busca órdenes recientes por cuenta (`/orders/search?seller=…&order.date_created.from=…`)
  y las procesa igual (la idempotencia evita duplicados).
- **Deriva**: job diario que compara, para cada vínculo, lo que ML muestra vs lo esperado y genera
  un reporte "drift" (no corrige solo en v1; botón "Re-empujar").
- **Worker**: cola en Mongo (`MlNotification`) procesada por un loop con `withLease`; lock por SKU
  para serializar movimientos del mismo producto. Sin Redis ni infra nueva. Si el volumen crece, se
  migra a una cola real sin cambiar el contrato.
- **Cuenta en `needs_reauth`**: sus vínculos quedan "desincronizados" y se avisa; al reconectar se
  fuerza un re-push completo de esa cuenta.
- **Kill switch**: toggle global "Sincronización de stock activa" (pausa todos los push, los
  movimientos se siguen registrando) + `mode: 'paused'` por vínculo.

## Alta inicial (onboarding de stock)

1. **Importar publicaciones** de cada cuenta (`/users/{id}/items/search` con scan + `GET /items?ids=`
   en lotes de 20), con variaciones, UP, logística y `SELLER_SKU` / `seller_custom_field`.
2. **Sugerir vínculos** agrupando por SKU del vendedor (y luego por título/código de barras) →
   pantalla de revisión donde el admin confirma/crea `StockItem` y `StockLink`.
3. **Conteo inicial** por SKU (`initial_count`), o tomar como punto de partida el stock local de
   una cuenta elegida.
4. Activar sync por SKU (no todo de golpe): primero un SKU de prueba, después el resto.

## API (admin real + sección `mercadolibre`; sub-toggle `mlStock` vía beta/SiteConfig)

```
GET    /api/ml/stock                         — SKUs (stock central, Full por cuenta, alertas) paginado
POST   /api/ml/stock                         — crear SKU
GET    /api/ml/stock/:id                     — detalle + vínculos + Full + últimos movimientos
PATCH  /api/ml/stock/:id                     — datos del SKU
POST   /api/ml/stock/:id/movimientos         — ingreso / ajuste / conteo (manual)
GET    /api/ml/stock/:id/movimientos         — libro mayor paginado
POST   /api/ml/stock/:id/vinculos            — vincular publicación
PATCH  /api/ml/vinculos/:linkId              — modo / buffer
DELETE /api/ml/vinculos/:linkId
POST   /api/ml/vinculos/:linkId/push         — re-empujar
GET    /api/ml/importacion/sugerencias       — publicaciones importadas + matching sugerido
POST   /api/ml/importacion/confirmar         — crea SKUs + vínculos en lote
GET    /api/ml/envios-full                   — envíos a Full
POST   /api/ml/envios-full                   — crear borrador
POST   /api/ml/envios-full/:id/despachar     — descuenta del central
POST   /api/ml/envios-full/:id/resolver      — resolver diferencias
GET    /api/ml/stock/alertas                 — negativos, deriva, devoluciones por revisar, cuentas desincronizadas
```

## Cliente

- Rutas: `/cuentas-ml/stock` (tabla SKU: central · publicable · Full por cuenta · estado de sync),
  `/cuentas-ml/stock/:id` (detalle + libro mayor + vínculos), `/cuentas-ml/importar`,
  `/cuentas-ml/envios-full`, `/cuentas-ml/envios-full/:id`, `/cuentas-ml/alertas`.
- Indicadores de sync por vínculo (✔ sincronizado / ⏳ pendiente / ⚠ error / ⏸ pausado).
- `queries/mercadolibre.js` se amplía con `mlStockKeys`; i18n en el mismo namespace `mercadolibre`.

## Tests

- Unit: cálculo de publicable (buffer, negativos → 0), coalescencia de push, anti-eco, mapeo de
  órdenes a movimientos (Full vs local, multi-línea, variaciones), idempotency keys.
- Integración (ML mockeado, `MongoMemoryReplSet`): venta en A → movimiento + push a B y C;
  misma notificación 2 veces → un solo movimiento; venta Full → central intacto; cancelación →
  reingreso; 409 de `x-version` → reintento; envío a Full con recepción parcial; reconciliación
  recupera una orden sin notificación; cuenta `needs_reauth` → vínculos marcados; kill switch.
- Prueba de concurrencia: N ventas simultáneas del mismo SKU → `onHand` final correcto e
  invariante `Σ delta` cumplida.
- Cliente (MSW): tabla de stock, libro mayor, flujo de importación, envío a Full.

## Fases

| Fase | Entregable | Estimación |
|---|---|---|
| 0 | Validar con cuentas reales: UP/stock distribuido en las publicaciones, tópicos MLA, API de inbound Full, comportamiento de pausa en 0 | 2 días |
| 1 | Modelos (`StockItem`, `StockMovement`, `StockLink`), libro mayor transaccional, movimientos manuales, pantallas de stock (sin sync) | 3–4 días |
| 2 | Importación de publicaciones + matching + vínculos + conteo inicial | 3 días |
| 3 | Worker de notificaciones + ventas/cancelaciones → movimientos + push con `x-version` + anti-eco (**solo lectura → escritura**: requiere scope `write`) | 4–5 días |
| 4 | Reconciliación de órdenes + reporte de deriva + alertas + kill switch | 2–3 días |
| 5 | Espejo de stock Full + envíos a Full (despacho, recepción, diferencias) | 4 días |
| 6 | Devoluciones por revisar, retiro de Full, multi-origen (`seller_warehouse`), kits/combos | a definir |

**Rollout sugerido**: Fase 3 primero en modo "simulación" (calcula y registra lo que empujaría, sin
escribir en ML) durante unos días, comparar con la realidad, y recién ahí activar el push.

## Riesgos

- **Escritura en ML con dinero real**: un bug baja stock en todas las cuentas a la vez → modo
  simulación, kill switch, activación por SKU, logs de cada push.
- **Sobreventa residual** por carreras → buffers + alertas; no se puede eliminar del todo.
- **API de Full limitada** (stock Full no editable, inbound posiblemente solo desde panel) → el
  flujo de envíos funciona aunque el alta sea manual en ML.
- **Migración de ML a User Products** en curso → soportar UP y legacy.
- **Notificaciones no garantizadas** → reconciliación periódica obligatoria.

## Preguntas abiertas

- **Q1.** ¿Hay **un solo depósito propio** o varios? (varios ⇒ multi-origen / `seller_warehouse`).
- **Q2.** ¿Los mismos productos están publicados en todas las cuentas, o cada cuenta tiene parte
  del catálogo? ¿Tienen SKU propio (`SELLER_SKU`) cargado hoy?
- **Q3.** ¿Vendés también fuera de ML (local, otra tienda)? Si sí, esos movimientos entrarían como
  manuales o vía otra integración.
- **Q4.** ¿Qué cuentas usan Full, y una misma publicación vende a la vez por Full y Flex?
- **Q5.** ¿Combos/kits (una publicación que descuenta varios SKUs)? Afecta el modelo (lista de
  materiales).
- **Q6.** Ante una devolución, ¿preferís reingreso automático o revisión manual (propuesta)?
