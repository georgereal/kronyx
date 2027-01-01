import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as App from "./Rating";

const Rating = App.Rating as unknown as React.FC<{ value: number; onRate?: (n: number) => void }>;
const shown = () => screen.getByLabelText("Rating").textContent;
afterEach(cleanup);

it("hidden: rounds to whole stars", () => {
  const { rerender } = render(<Rating value={2.4} />);
  expect(shown()).toBe("★★☆☆☆");
  rerender(<Rating value={2.5} />);
  expect(shown()).toBe("★★★☆☆");
});
it("hidden: stays between 0 and 5", () => {
  const { rerender } = render(<Rating value={-2} />);
  expect(shown()).toBe("☆☆☆☆☆");
  rerender(<Rating value={9} />);
  expect(shown()).toBe("★★★★★");
});
it("hidden: five named buttons, and only with onRate", () => {
  const { rerender } = render(<Rating value={1} />);
  expect(screen.queryAllByRole("button")).toHaveLength(0);
  rerender(<Rating value={1} onRate={() => undefined} />);
  expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["1 star", "2 stars", "3 stars", "4 stars", "5 stars"]);
});
it("hidden: a click tells the number, on the current one 0", () => {
  const onRate = vi.fn();
  render(<Rating value={3} onRate={onRate} />);
  fireEvent.click(screen.getByRole("button", { name: "5 stars" }));
  fireEvent.click(screen.getByRole("button", { name: "3 stars" }));
  expect(onRate.mock.calls.map((c) => c[0])).toEqual([5, 0]);
  expect(shown()).toBe("★★★☆☆");
});
it("hidden: the current one is marked as pressed", () => {
  render(<Rating value={4} onRate={() => undefined} />);
  expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "false", "false", "true", "false"]);
});
