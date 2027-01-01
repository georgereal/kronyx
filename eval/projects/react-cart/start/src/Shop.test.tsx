import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Product } from "./cart";
import { Shop } from "./Shop";

const PRODUCTS: Product[] = [
  { id: "tea", name: "Tea", price: 450, stock: 3 },
  { id: "cup", name: "Cup", price: 1200, stock: 1 },
];

beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("adds up what is in the cart", () => {
  render(<Shop products={PRODUCTS} />);
  expect(screen.getByRole("status").textContent).toBe("Total: 0.00 €");
  fireEvent.click(screen.getByRole("button", { name: "Add Tea" }));
  fireEvent.click(screen.getByRole("button", { name: "Add Tea" }));
  fireEvent.click(screen.getByRole("button", { name: "Add Cup" }));
  expect(screen.getByRole("status").textContent).toBe("Total: 21.00 €");
});
