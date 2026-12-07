import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { showToast } from "@yuanchat/shared";
import { Composer } from "../chat/Composer";

vi.mock("@yuanchat/shared", async (load) => ({
  ...(await load<typeof import("@yuanchat/shared")>()),
  showToast: vi.fn(),
}));

describe("Composer text length", () => {
  it.each([false, true])(
    "retains excess text before invoking either action (edit=%s)",
    (editing) => {
      const action = vi.fn();
      render(
        <MemoryRouter>
          <Composer
            onSend={action}
            editingMessageId={editing ? "editing" : null}
            onSaveEdit={action}
          />
        </MemoryRouter>,
      );
      const input = screen.getByRole("textbox");
      const boundary = "🚀".repeat(4000);
      const tooLong = boundary + "🚀";
      fireEvent.change(input, { target: { value: tooLong } });
      fireEvent.keyDown(input, { key: "Enter" });

      expect(action).not.toHaveBeenCalled();
      expect(input).toHaveValue(tooLong);
      expect(showToast).toHaveBeenCalledWith("error", expect.stringContaining("4000"));

      fireEvent.change(input, { target: { value: " " + boundary + " " } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(action.mock.calls[0]?.[0]).toBe(boundary);
    },
  );
});
