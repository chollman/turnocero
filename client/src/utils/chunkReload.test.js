import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  shouldReloadForChunkError,
  installChunkErrorReload,
  CHUNK_RELOAD_COOLDOWN_MS,
} from "./chunkReload";
import { STORAGE_KEYS } from "./storageKeys";

describe("shouldReloadForChunkError", () => {
  beforeEach(() => sessionStorage.clear());

  it("permite recargar la primera vez y guarda el timestamp", () => {
    expect(shouldReloadForChunkError(1000)).toBe(true);
    expect(sessionStorage.getItem(STORAGE_KEYS.CHUNK_RELOAD_AT)).toBe("1000");
  });

  it("bloquea una segunda recarga dentro del cooldown (evita loops)", () => {
    shouldReloadForChunkError(1000);
    expect(shouldReloadForChunkError(1000 + CHUNK_RELOAD_COOLDOWN_MS - 1)).toBe(
      false,
    );
  });

  it("vuelve a permitir recargar pasado el cooldown", () => {
    shouldReloadForChunkError(1000);
    expect(shouldReloadForChunkError(1000 + CHUNK_RELOAD_COOLDOWN_MS)).toBe(
      true,
    );
  });
});

describe("installChunkErrorReload", () => {
  beforeEach(() => sessionStorage.clear());

  it("recarga ante vite:preloadError y previene el error", () => {
    const reload = vi.fn();
    const off = installChunkErrorReload(window, reload);
    const event = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(event);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    off();
  });

  it("no recarga dos veces seguidas", () => {
    const reload = vi.fn();
    const off = installChunkErrorReload(window, reload);
    window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
    window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
    expect(reload).toHaveBeenCalledTimes(1);
    off();
  });

  it("el cleanup remueve el listener", () => {
    const reload = vi.fn();
    installChunkErrorReload(window, reload)();
    window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
    expect(reload).not.toHaveBeenCalled();
  });
});
