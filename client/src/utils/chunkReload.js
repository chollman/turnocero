import { STORAGE_KEYS } from "./storageKeys";

// Tras un deploy, una pestaña abierta con la versión vieja puede pedir un chunk
// lazy (import dinámico) cuyo hash ya no existe en el server. Vite emite
// `vite:preloadError` en ese caso: recargamos para traer el index.html nuevo.
// El guard en sessionStorage evita un loop de recargas si el chunk sigue
// fallando por otro motivo (ej. sin red).
export const CHUNK_RELOAD_COOLDOWN_MS = 10_000;

export function shouldReloadForChunkError(now = Date.now()) {
  try {
    const last = Number(sessionStorage.getItem(STORAGE_KEYS.CHUNK_RELOAD_AT));
    if (last && now - last < CHUNK_RELOAD_COOLDOWN_MS) return false;
    sessionStorage.setItem(STORAGE_KEYS.CHUNK_RELOAD_AT, String(now));
    return true;
  } catch {
    // sessionStorage no disponible: recargamos igual (mejor que pantalla rota).
    return true;
  }
}

export function installChunkErrorReload(
  win = window,
  reload = () => win.location.reload(),
) {
  const handler = (event) => {
    if (!shouldReloadForChunkError()) return;
    event.preventDefault(); // evita que Vite re-lance el error
    reload();
  };
  win.addEventListener("vite:preloadError", handler);
  return () => win.removeEventListener("vite:preloadError", handler);
}
