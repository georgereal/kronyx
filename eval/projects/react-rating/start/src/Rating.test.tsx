import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { Rating } from "./Rating";

afterEach(cleanup);

it("shows the stars", () => {
  render(<Rating value={3} />);
  expect(screen.getByLabelText("Rating").textContent).toBe("★★★☆☆");
});
