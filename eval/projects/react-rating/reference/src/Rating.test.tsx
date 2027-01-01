import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Rating } from "./Rating";

afterEach(cleanup);

it("shows the stars", () => {
  render(<Rating value={3} />);
  expect(screen.getByLabelText("Rating").textContent).toBe("★★★☆☆");
});

it("rounds and stays between 0 and 5", () => {
  const { rerender } = render(<Rating value={3.5} />);
  expect(screen.getByLabelText("Rating").textContent).toBe("★★★★☆");
  rerender(<Rating value={7} />);
  expect(screen.getByLabelText("Rating").textContent).toBe("★★★★★");
});

it("tells the star that was clicked, and 0 for the current one", () => {
  const onRate = vi.fn();
  render(<Rating value={2} onRate={onRate} />);
  fireEvent.click(screen.getByRole("button", { name: "4 stars" }));
  fireEvent.click(screen.getByRole("button", { name: "2 stars" }));
  expect(onRate.mock.calls).toEqual([[4], [0]]);
});

it("has no buttons when nobody listens", () => {
  render(<Rating value={2} />);
  expect(screen.queryAllByRole("button")).toHaveLength(0);
});
