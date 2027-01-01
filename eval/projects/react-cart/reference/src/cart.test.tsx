import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { discount, loadCart, type Product } from "./cart";
import { Shop } from "./Shop";

const PRODUCTS: Product[] = [
  { id: "tea", name: "Tea", price: 450, stock: 3 },
  { id: "cup", name: "Cup", price: 1200, stock: 1 },
];
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("stops at the stock, and takes away", () => {
  render(<Shop products={PRODUCTS} />);
  click("Add Cup");
  expect(screen.getByRole("button", { name: "Add Cup" }).hasAttribute("disabled")).toBe(true);
  click("Less Cup");
  expect(screen.getByText("Your cart is empty")).toBeTruthy();
});

it("knows the codes", () => {
  expect(discount(" save10 ", 455)).toEqual({ off: 46 });
  expect(discount("SAVE20", 4999)).toEqual({ error: "Code needs 50.00 € or more" });
  expect(discount("X", 1)).toEqual({ error: "Unknown code" });
});

it("loads only what still fits", () => {
  localStorage.setItem("cart", JSON.stringify({ tea: 9, cup: -1, gone: 2 }));
  expect(loadCart(PRODUCTS)).toEqual({ tea: 3 });
  localStorage.setItem("cart", "{");
  expect(loadCart(PRODUCTS)).toEqual({});
});

it("orders, and keeps the cart when that fails", async () => {
  const onOrder = vi.fn().mockRejectedValueOnce(new Error("no")).mockResolvedValueOnce(undefined);
  render(<Shop products={PRODUCTS} onOrder={onOrder} />);
  click("Add Tea");
  click("Order");
  expect((await screen.findByRole("alert")).textContent).toBe("The order could not be sent");
  expect(screen.getByText("1 × Tea")).toBeTruthy();
  click("Order");
  await screen.findByText("Thank you");
  expect(onOrder).toHaveBeenLastCalledWith({ items: [{ id: "tea", count: 1 }], total: 450 });
});
