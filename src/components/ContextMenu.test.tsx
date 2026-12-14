// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextMenu } from "./ContextMenu";

afterEach(cleanup);

describe("ContextMenu", () => {
  const open = () => {
    const onClose = vi.fn();
    render(
      <div>
        <span>elsewhere</span>
        <ContextMenu x={10} y={10} onClose={onClose}>
          <button>Set as carousel target</button>
        </ContextMenu>
      </div>,
    );
    return onClose;
  };

  it("draws its items", () => {
    open();
    expect(screen.getByRole("menu").contains(screen.getByText("Set as carousel target"))).toBe(true);
  });

  it("closes on Escape and on a click elsewhere, not on a click inside", () => {
    const onClose = open();
    fireEvent.mouseDown(screen.getByText("Set as carousel target"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByText("elsewhere"));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
