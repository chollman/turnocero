import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import useAppUpdate, { UPDATE_CHECK_INTERVAL_MS } from "./useAppUpdate";

function mockServiceWorker({ controller = {} } = {}) {
  const target = new EventTarget();
  const reg = { update: vi.fn().mockResolvedValue(undefined) };
  const sw = {
    controller,
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    getRegistration: vi.fn().mockResolvedValue(reg),
    fire: () => target.dispatchEvent(new Event("controllerchange")),
  };
  Object.defineProperty(navigator, "serviceWorker", {
    value: sw,
    configurable: true,
  });
  return { sw, reg };
}

describe("useAppUpdate", () => {
  let original;
  beforeEach(() => {
    original = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  });
  afterEach(() => {
    vi.useRealTimers();
    if (original) Object.defineProperty(navigator, "serviceWorker", original);
    else delete navigator.serviceWorker;
  });

  it("no rompe si el browser no soporta service workers", () => {
    Object.defineProperty(navigator, "serviceWorker", {
      value: undefined,
      configurable: true,
    });
    const { result } = renderHook(() => useAppUpdate());
    expect(result.current.updateAvailable).toBe(false);
  });

  it("marca updateAvailable cuando un SW nuevo toma control", () => {
    const { sw } = mockServiceWorker();
    const { result } = renderHook(() => useAppUpdate());
    act(() => sw.fire());
    expect(result.current.updateAvailable).toBe(true);
  });

  it("ignora el primer controllerchange si la página no tenía SW (instalación inicial)", () => {
    const { sw } = mockServiceWorker({ controller: null });
    const { result } = renderHook(() => useAppUpdate());
    act(() => sw.fire());
    expect(result.current.updateAvailable).toBe(false);
    act(() => sw.fire());
    expect(result.current.updateAvailable).toBe(true);
  });

  it("dismiss oculta el aviso", () => {
    const { sw } = mockServiceWorker();
    const { result } = renderHook(() => useAppUpdate());
    act(() => sw.fire());
    act(() => result.current.dismiss());
    expect(result.current.updateAvailable).toBe(false);
  });

  it("chequea sw.js periódicamente", async () => {
    vi.useFakeTimers();
    const { reg } = mockServiceWorker();
    renderHook(() => useAppUpdate());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS);
    });
    expect(reg.update).toHaveBeenCalledTimes(1);
  });

  it("chequea sw.js al volver a la pestaña", async () => {
    const { reg } = mockServiceWorker();
    renderHook(() => useAppUpdate());
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(reg.update).toHaveBeenCalledTimes(1);
  });
});
