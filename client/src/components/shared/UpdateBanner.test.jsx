import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import UpdateBanner from "./UpdateBanner";

const hookState = {
  updateAvailable: false,
  reload: vi.fn(),
  dismiss: vi.fn(),
};
vi.mock("../../hooks/useAppUpdate", () => ({
  default: () => hookState,
}));

describe("UpdateBanner", () => {
  beforeEach(() => {
    hookState.updateAvailable = false;
    hookState.reload.mockClear();
    hookState.dismiss.mockClear();
  });

  it("no renderiza nada si no hay versión nueva", () => {
    const { container } = render(<UpdateBanner />);
    expect(container).toBeEmptyDOMElement();
  });

  it("muestra el aviso cuando hay versión nueva", () => {
    hookState.updateAvailable = true;
    render(<UpdateBanner />);
    expect(screen.getByText("Hay una nueva versión")).toBeInTheDocument();
  });

  it("'Actualizar' recarga la app", async () => {
    hookState.updateAvailable = true;
    render(<UpdateBanner />);
    await userEvent.click(screen.getByRole("button", { name: "Actualizar" }));
    expect(hookState.reload).toHaveBeenCalledTimes(1);
  });

  it("'Después' descarta el aviso", async () => {
    hookState.updateAvailable = true;
    render(<UpdateBanner />);
    await userEvent.click(screen.getByRole("button", { name: "Después" }));
    expect(hookState.dismiss).toHaveBeenCalledTimes(1);
  });
});
