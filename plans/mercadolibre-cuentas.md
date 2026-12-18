# MercadoLibre — Conexión de cuentas y "Cuenta corriente" (Plan 1 de 2)

> Estado: **plan, sin código**. Rama sugerida: `feature/ml-cuentas`.
> Plan siguiente (depende de este): [mercadolibre-stock-central.md](mercadolibre-stock-central.md).

## Context

El administrador opera **varias cuentas de vendedor de MercadoLibre** y hoy tiene que entrar a cada
una por separado para revisar el menú **"Cuenta corriente"** (cargos, facturas, pagos, saldo).
Objetivo de este plan:

1. **Conectar N cuentas de MercadoLibre** a la app vía OAuth (sin guardar contraseñas).
2. **Ver, desde un solo lugar, las pantallas de "Cuenta corriente" de cada cuenta**, y un
   **consolidado** de todas.
3. Dejar armada la **infraestructura común** (cliente HTTP de ML, tokens, webhooks, jobs) que el
   Plan 2 (stock central) va a reutilizar.

Fuera de alcance: escribir nada en ML (este plan es **solo lectura**), stock, publicaciones,
preguntas, mensajería.

## Decisiones propuestas (a confirmar)

| # | Decisión | Propuesta | Por qué |
|---|---|---|---|
| D1 | ¿Dónde vive? | Módulo **aislado** dentro de turnocero (`server/services/ml/`, `server/routes/ml/`, `client/src/pages/mercadolibre/`), sección `mercadolibre` en `SiteConfig` (default `false`), **solo admins reales** (`isActuallyAdmin`, como `/base-de-datos`). | Reusa auth, admin, i18n, jobs, deploy. El dominio no tiene nada que ver con juegos de mesa → mantenerlo desacoplado para poder extraerlo a otra app si crece (ver "Pregunta abierta Q1"). |
| D2 | Una app de ML o varias | **Una sola app** registrada en `developers.mercadolibre.com.ar`; cada cuenta vendedora la **autoriza**. | Es el modelo estándar de ML: una app, muchos `user_id` autorizados. |
| D3 | Datos: ¿en vivo o cacheados? | **Cacheados en Mongo** (L2), con sync programado + botón "Actualizar" con cooldown (mismo patrón que BG Watch). | La doc de facturación pide explícitamente **no** consultar en lotes masivos/paralelos ni con alta frecuencia; recomienda cachear y paginar con `from_id`. |
| D4 | Moneda / país | Solo **MLA (Argentina, ARS)** en v1. `siteId` se guarda igual por si aparece otra. | Simplifica formateo y reglas fiscales (percepciones). |
| D5 | Tokens | Guardados **cifrados AES-256-GCM** con una key propia `ML_TOKENS_KEY` (generalizando [server/utils/encryption.js](../server/utils/encryption.js), que hoy lee fijo `BGG_CREDS_KEY`). | Mismo criterio que credenciales BGG; key separada = rotación independiente. |

## Paso 0 — Relevamiento de "Cuenta corriente" (bloqueante, corto)

No hay doc pública que describa el menú "Cuenta corriente" pantalla por pantalla, así que antes de
codear hay que **mapear cada pantalla que ve el admin a un endpoint de la API**. Mapeo tentativo,
a validar con capturas reales de una cuenta:

| Pantalla (tentativa) | Fuente API | Notas |
|---|---|---|
| Períodos de facturación | `GET /billing/integration/monthly/periods` | Últimos 6–12 períodos (paginado). Keys `YYYY-MM-01`. |
| Resumen del período (cargos, bonificaciones, impuestos, total a pagar) | `GET /billing/integration/periods/key/{key}/summary/details` | Período abierto cambia día a día; cerrados son inmutables. |
| Detalle de cargos de ventas (comisiones, costo de envío, publicidad, cargos por servicio) | `GET /billing/integration/periods/key/{key}/group/ML/details` | Paginado (`limit` máx 1000, `from_id`). |
| Movimientos de Mercado Pago | `GET /billing/integration/periods/key/{key}/group/MP/details` | Ídem. |
| Facturas emitidas por ML (PDF/XML) | endpoints de documentos de "Reportes de facturación" | Descarga bajo demanda, no se cachea el binario. |
| Percepciones / retenciones | "Resumen de percepciones" (doc `resumen-percepciones`) | Específico AR. |
| Pagos / provisiones | doc `provisiones` | A confirmar si coincide con "Pagos realizados" del menú. |
| Saldo / dinero disponible | API de Mercado Pago (reportes de dinero en cuenta / liberaciones) | **Riesgo:** puede requerir credenciales/app de Mercado Pago distintas del token de ML. Si es así → fase aparte. |

**Entregable del Paso 0:** tabla final "pantalla → endpoint → campos → frecuencia de cambio", y lista
de pantallas **sin API** (esas quedan fuera o como link directo a ML).

## Arquitectura

### 1. Registro de la app en ML (manual, una vez)

- App en `developers.mercadolibre.com.ar` con scopes `read` + `offline_access` (y `write` recién en
  el Plan 2).
- **Redirect URI:** `https://api.turnocero.com/api/ml/oauth/callback` (backend; tiene que ser HTTPS
  público → Render ya cumple). En dev: túnel (ngrok/cloudflared) o un redirect URI de dev aparte.
- **URL de notificaciones:** `https://api.turnocero.com/api/ml/notificaciones` (se deja creada acá;
  los tópicos se activan en el Plan 2).
- Env server: `ML_CLIENT_ID`, `ML_CLIENT_SECRET`, `ML_REDIRECT_URI`, `ML_TOKENS_KEY`.

### 2. Flujo OAuth (authorization code + PKCE)

1. Admin toca "Conectar cuenta" → `POST /api/ml/oauth/start` (admin) devuelve la URL de
   `auth.mercadolibre.com.ar/authorization?response_type=code&client_id=…&redirect_uri=…&state=…&code_challenge=…`.
2. `state` = token firmado (JWT corto, 10 min) con `adminId` + nonce; el `code_verifier` se guarda
   en un doc efímero `MlOAuthState` (TTL index 10 min). Protege CSRF y ata el callback al admin.
3. El admin inicia sesión **con la cuenta vendedora** en ML y autoriza.
   ⚠️ Si el navegador ya tiene otra cuenta de ML logueada, ML autoriza esa. La UI tiene que avisarlo
   ("cerrá sesión en ML o usá una ventana privada antes de conectar otra cuenta").
4. `GET /api/ml/oauth/callback?code&state` → valida `state`, canjea `code` en `POST /oauth/token`,
   llama `GET /users/me` para `id`, `nickname`, `site_id`, y hace upsert de `MlAccount` por
   `mlUserId`. Redirige al cliente a `/cuentas-ml?conectada=<nickname>` (o `?error=...`).
5. Reconectar una cuenta existente = mismo flujo; el upsert reemplaza tokens y limpia `needs_reauth`.

### 3. Modelo de datos

```js
// server/models/MlAccount.js
{
  mlUserId:   { type: Number, unique: true },
  nickname:   String,
  siteId:     String,          // 'MLA'
  alias:      String,          // nombre amigable que pone el admin ("Tienda Norte")
  color:      String,          // para distinguirla en el consolidado (token de marca)
  tokens: {                    // select: false, nunca en toJSON
    access:  String,           // cifrado
    refresh: String,           // cifrado
    expiresAt: Date,
    scopes: [String],
  },
  status:     { enum: ['active', 'needs_reauth', 'disconnected'] },
  refreshLock: Date,           // lock optimista para refresh (ver §4)
  connectedBy: ObjectId(User),
  connectedAt: Date,
  lastSyncAt:  { billing: Date },
  lastError:   { at: Date, code: String, message: String },
}
```

Caché de facturación (L2, mismo patrón que `BggPlay`/`BggCollection`):

- `MlBillingPeriod` — `{ account, key: 'YYYY-MM-01', closed: Boolean, summary: Mixed, fetchedAt }`,
  unique `(account, key)`. Cerrado ⇒ no se vuelve a pedir nunca (salvo "forzar").
- `MlBillingDetail` — `{ account, periodKey, group: 'ML'|'MP', detailId, date, type, subtype,
  amount, currency, orderId?, itemId?, raw: Mixed }`, unique `(account, group, detailId)`.
  Upsert idempotente; índices por `(account, periodKey, group, date)` para paginar/filtrar en Mongo.
- `MlAuditLog` — quién conectó/desconectó/forzó sync y cuándo (datos financieros ⇒ trazabilidad).

### 4. Cliente HTTP de ML — `server/services/ml/client.js`

Pieza central que reutiliza el Plan 2.

- `mlFetch(account, path, { method, query, body, headers })` → agrega `Authorization: Bearer`,
  `fetch` nativo (Node 22), timeout, parsea JSON.
- **Refresh proactivo**: si `expiresAt - now < 10 min` refresca antes de llamar. El access token
  dura ~6 h.
- **Refresh token de un solo uso (rota en cada refresh)** ⇒ dos refresh concurrentes invalidan la
  cuenta. Lock atómico: `findOneAndUpdate({ _id, $or: [{refreshLock: null}, {refreshLock: {$lt: now-30s}}] }, { refreshLock: now })`;
  quien no lo obtiene espera y relee el token. Funciona con varias instancias de Render.
- En `401` → un refresh + reintento; si vuelve a fallar o ML responde `invalid_grant` →
  `status = 'needs_reauth'`, se notifica a los admins (notificación in-app nueva `ml_account_needs_reauth`).
- `429`/`5xx` → backoff exponencial con jitter (máx 3 intentos). Cola simple **serializada por
  cuenta** para los syncs de facturación (la doc pide no paralelizar).
- Todo el acceso a ML pasa por acá → los tests mockean un solo módulo.

### 5. Sync de facturación — `server/services/ml/billingSync.js`

- `syncPeriods(account)` → lista períodos, upsert de `MlBillingPeriod`.
- `syncPeriod(account, key, { force })` → summary + details ML + MP (paginando con `from_id`).
  Si el período está `closed` y ya está en Mongo y no hay `force` → no hace nada.
- **Job** `server/jobs/mlBillingSync.js` (bootea en `server.js`, nunca en `app.js`; bajo
  `withLease` de [cronLease.js](../server/utils/cronLease.js)): 1 vez por día de madrugada,
  recorre cuentas `active` **en serie** y sincroniza el período abierto + el anterior.
- **Manual**: botón "Actualizar" por cuenta/período → `POST /api/ml/cuentas/:id/sync` con cooldown
  server-side (ej. 5 min por cuenta, 409 si está en curso) + countdown visual en el cliente.

### 6. API (todas `protect` + admin real + `requireSection('mercadolibre')`)

```
POST   /api/ml/oauth/start                         — devuelve URL de autorización
GET    /api/ml/oauth/callback                      — (público, validado por state) canje del code
GET    /api/ml/cuentas                             — lista de cuentas (sin tokens) + estado + lastSync
PATCH  /api/ml/cuentas/:id                         — alias / color
DELETE /api/ml/cuentas/:id                         — desconectar (borra tokens, conserva caché opcional)
POST   /api/ml/cuentas/:id/sync                    — sync manual (cooldown)
GET    /api/ml/cuentas/:id/periodos                — períodos + resumen
GET    /api/ml/cuentas/:id/periodos/:key           — resumen del período
GET    /api/ml/cuentas/:id/periodos/:key/detalle   — ?grupo=ML|MP&tipo&desde&hasta&page (desde Mongo)
GET    /api/ml/cuentas/:id/facturas/:docId         — proxy de descarga (stream, sin cachear)
GET    /api/ml/consolidado?periodo=YYYY-MM-01      — totales por cuenta + total general
POST   /api/ml/notificaciones                      — webhook (responde 200 inmediato; en este plan solo persiste y loguea)
```

Errores con el formato estándar `{ message }` vía `req.t('errors:...')`.

### 7. Cliente

- Rutas (slugs en castellano): `/cuentas-ml` (lista + "Conectar cuenta" + consolidado),
  `/cuentas-ml/:id` (cuenta: estado, períodos), `/cuentas-ml/:id/cuenta-corriente/:periodo`
  (pantallas del Paso 0 como tabs: Resumen · Cargos · Mercado Pago · Facturas · Percepciones).
- Gate: `<AdminRoute>` con `isActuallyAdmin` + `<SectionGate section="mercadolibre">`; item en el
  Sidebar solo para admins reales.
- `client/src/queries/mercadolibre.js` con `mlKeys` (`all`, `accounts()`, `periods(id)`,
  `period(id,key)`, `details(id,key,params)`, `consolidated(key)`); escrituras como funciones async
  + `invalidateQueries` (respuesta paginada) según la convención del repo.
- Componentes: `MlAccountCard` (estado: activa / requiere reconexión / error, último sync),
  `BillingSummary`, `BillingDetailTable` (filtros + paginación + export CSV), `ConsolidatedTable`.
  Montos con `formatNumber` de `utils/locale.js` (nunca `"es-AR"` hardcodeado), colores por token.
- Namespace i18n nuevo `mercadolibre` (es + en). Los nombres de tipos de cargo que devuelve ML se
  muestran tal cual vienen (son datos), con mapeo i18n solo para los que conozcamos.
- Responsive: tablas → cards en `--phone`.

### 8. Seguridad

- Tokens cifrados, `select: false`, fuera de `toJSON`, nunca logueados (redactar en `logger`).
- Callback OAuth validado por `state` firmado + PKCE; nada se asocia a un admin sin `state` válido.
- Webhook: ML no firma las notificaciones → validar que `user_id` sea una cuenta conectada y
  `application_id === ML_CLIENT_ID`, y **siempre releer el recurso desde la API** (nunca confiar en
  el body).
- Desconectar borra tokens localmente; la UI explica que para revocar del todo hay que quitar la
  app en la cuenta de ML ("Seguridad → Aplicaciones conectadas").
- Auditoría en `MlAuditLog`.

### 9. Tests (Constitución §1)

- Unit: `encryption` con key parametrizable, lock de refresh (dos refresh concurrentes → un solo
  canje), backoff, mapeo de details, cálculo del consolidado.
- Integración (supertest + mongodb-memory-server, ML mockeado en `tests/mocks/mlApi.js`): flujo
  OAuth completo (state inválido/expirado, cuenta ya conectada, reconexión), 401→refresh→ok,
  `invalid_grant`→`needs_reauth`+notificación, sync idempotente (correr 2 veces no duplica),
  período cerrado no se re-pide, cooldown 409, gates (no admin → 403, sección apagada → 403).
- Cliente (MSW): lista de cuentas con sus estados, tabs del período, filtros, consolidado,
  paridad i18n.

## Fases

| Fase | Entregable | Estimación |
|---|---|---|
| 0 | Relevamiento de pantallas ↔ endpoints (con cuenta real + app de dev registrada) | 1–2 días |
| 1 | `MlAccount`, OAuth start/callback, cliente ML con refresh/lock, lista de cuentas, conectar/desconectar/reconectar, sección `mercadolibre` en SiteConfig + panel | 3–4 días |
| 2 | Sync de facturación (períodos, resumen, detalle ML/MP), job diario, sync manual | 3 días |
| 3 | Pantallas de cuenta corriente por cuenta (tabs) + descarga de facturas | 3 días |
| 4 | Consolidado multi-cuenta + export CSV | 1–2 días |
| 5 | Saldo Mercado Pago (si el Paso 0 confirma que es viable con el token de ML o con app MP aparte) | 2–3 días |
| 6 | Webhook receptor genérico (persistir + dedupe), base para Plan 2 | 1 día |

## Riesgos

- **API de facturación limitada / sin cobertura de alguna pantalla** → mitigado por el Paso 0.
- **Saldo MP** puede necesitar integración con Mercado Pago aparte.
- **Refresh token rotativo**: un bug de concurrencia desconecta la cuenta → lock + tests dedicados.
- **Rate limits** de ML: sync serializado y cacheado.
- **Cambios de API de ML** (versionados por header en algunos recursos) → todo pasa por `client.js`.

## Preguntas abiertas

- **Q1.** ¿Querés que esto viva dentro de turnocero (como se propone) o preferís una app separada?
  Técnicamente es más simple acá; conceptualmente no tiene relación con la comunidad de juegos.
- **Q2.** ¿Las cuentas de ML son todas tuyas (vos tenés el login de cada una) o de terceros que
  tendrían que autorizar ellos mismos? Si son de terceros, conviene un link de invitación que el
  dueño de la cuenta abra (el flujo OAuth ya lo soporta con un `state` emitido por el admin).
- **Q3.** ¿Solo vos como admin, o otros admins también ven estas cuentas? ¿Hace falta permiso por
  cuenta?
- **Q4.** ¿Me pasás capturas del menú "Cuenta corriente" de una cuenta para cerrar el Paso 0?
- **Q5.** ¿Cuántas cuentas aproximadamente y cuántos movimientos por mes? (dimensiona sync y caché).
