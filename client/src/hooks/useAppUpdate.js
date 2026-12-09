import { useEffect, useState } from "react";

// Detecta que se desplegó una versión nueva mientras la app estaba abierta.
//
// El SW (src/sw.js) hace skipWaiting + clients.claim, así que en cuanto el
// browser baja un sw.js nuevo, éste toma control de la pestaña y dispara
// `controllerchange`. Pero el JS que ya está corriendo sigue siendo el viejo
// hasta recargar → avisamos con un banner en vez de recargar solos (no
// queremos pisar un formulario a medio llenar).
//
// Además forzamos el chequeo de sw.js periódicamente y al volver a la pestaña:
// por defecto el browser solo lo revisa en navegaciones, y una SPA/PWA abierta
// por horas casi nunca navega "de verdad".
export const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;

export default function useAppUpdate() {
  const [updateAvailable, setUpdateAvailable] = useState(false);

  useEffect(() => {
    const sw = typeof navigator !== "undefined" && navigator.serviceWorker;
    if (!sw) return undefined;

    // Si la página no tenía controller, el primer `controllerchange` es la
    // instalación inicial del SW, no una versión nueva.
    let hadController = !!sw.controller;
    const onControllerChange = () => {
      if (hadController) setUpdateAvailable(true);
      hadController = true;
    };

    const checkForUpdate = async () => {
      try {
        const reg = await sw.getRegistration?.();
        await reg?.update();
      } catch {
        /* offline o SW no registrado — se reintenta en el próximo tick */
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") checkForUpdate();
    };

    sw.addEventListener("controllerchange", onControllerChange);
    document.addEventListener("visibilitychange", onVisibility);
    const interval = setInterval(checkForUpdate, UPDATE_CHECK_INTERVAL_MS);

    return () => {
      sw.removeEventListener("controllerchange", onControllerChange);
      document.removeEventListener("visibilitychange", onVisibility);
      clearInterval(interval);
    };
  }, []);

  return {
    updateAvailable,
    reload: () => window.location.reload(),
    dismiss: () => setUpdateAvailable(false),
  };
}
