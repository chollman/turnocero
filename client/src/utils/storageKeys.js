// Centralización de las keys de Web Storage usadas en la app. Antes vivían
// como strings sueltos en AuthContext, VerifyEmail, ResetPassword, etc. —
// un typo o rename silencioso podía romper la app sin warning.
//
// Object.freeze evita mutación accidental.

export const STORAGE_KEYS = Object.freeze({
  // localStorage
  TOKEN: "token",
  VIEW_AS_USER: "viewAsUser",
  THEME: "turnocero_theme",
  // Idioma de la UI: "es" (default) | "en". Lo maneja languageSlice y lo
  // reaplica el script inline de index.html (atributo <html lang>) pre-hidratación.
  LANGUAGE: "turnocero_language",
  SIDEBAR_COLLAPSED: "turnocero_sidebar_collapsed",
  // Última ruta visitada — para restaurarla cuando la PWA (standalone) arranca
  // en el start_url "/" y pierde el deep-link al refrescar/reabrir.
  LAST_ROUTE: "turnocero_last_route",
  // Estado del prompt proactivo de notificaciones push: JSON
  // { dismissedAt: epochMs|null, sessionCount: number }.
  PUSH_PROMPT: "turnocero_push_prompt",
  // Cuántas veces el usuario cerró la sugerencia de la burbuja del agente de
  // carga de partidas (BG Watch). A partir de 3 se muestra solo el ícono.
  PLAY_AGENT_DISMISSALS: "turnocero_play_agent_dismissals",
  // sessionStorage
  BANNED_MESSAGE: "bannedMessage",
  FLASH_MESSAGE: "flashMessage",
  PENDING_VERIFY_EMAIL: "turnocero_pending_verify_email",
  // Epoch ms del último reload automático por un chunk JS que ya no existe
  // (deploy nuevo con la pestaña abierta). Evita loops de recarga.
  CHUNK_RELOAD_AT: "turnocero_chunk_reload_at",
});
