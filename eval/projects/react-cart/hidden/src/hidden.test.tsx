import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as App from "./Shop";

interface P { id: string; name: string; price: number; stock: number }
const Shop = App.Shop as unknown as React.FC<{ products: readonly P[]; onOrder?: (o: unknown) => Promise<void> }>;
const PRODUCTS: P[] = [
  { id: "tea", name: "Tea", price: 455, stock: 3 },
  { id: "cup", name: "Cup", price: 1200, stock: 1 },
  { id: "pot", name: "Pot", price: 4000, stock: 5 },
];
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const click = (...names: string[]) => names.forEach((n) => fireEvent.click(button(n)));
const total = () => screen.getByRole("status").textContent;
const code = (text: string) => { fireEvent.change(screen.getByLabelText("Code"), { target: { value: text } }); click("Apply"); };
const line = (text: string) => screen.queryByText(text);

beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("hidden: the cart's lines, in the products' order, and the empty cart", () => {
  render(<Shop products={PRODUCTS} />);
  expect(line("Your cart is empty")).toBeTruthy();
  click("Add Pot", "Add Tea", "Add Tea");
  expect(line("Your cart is empty")).toBeNull();
  const items = [...screen.getByRole("list", { name: "Cart" }).querySelectorAll("li")].map((l) => l.textContent ?? "");
  expect(items[0]).toContain("2 × Tea");
  expect(items[1]).toContain("1 × Pot");
});
it("hidden: less takes one, remove takes all", () => {
  render(<Shop products={PRODUCTS} />);
  click("Add Tea", "Add Tea", "Less Tea");
  expect(line("1 × Tea")).toBeTruthy();
  click("Add Tea", "Remove Tea");
  expect(line("Your cart is empty")).toBeTruthy();
  expect(total()).toBe("Total: 0.00 €");
});
it("hidden: no more than the stock", () => {
  render(<Shop products={PRODUCTS} />);
  click("Add Cup");
  expect(button("Add Cup").disabled).toBe(true);
  click("Less Cup");
  expect(button("Add Cup").disabled).toBe(false);
});
it("hidden: SAVE10 in any case, rounded, and it follows the cart", () => {
  render(<Shop products={PRODUCTS} />);
  click("Add Tea");
  code(" save10 ");
  expect(line("Discount: 0.46 €")).toBeTruthy();
  expect(total()).toBe("Total: 4.09 €");
  click("Add Cup");
  expect(total()).toBe("Total: 14.89 €");
});
it("hidden: SAVE20 needs 50 euros, also after the cart changed", () => {
  render(<Shop products={PRODUCTS} />);
  click("Add Pot", "Add Cup");
  code("SAVE20");
  expect(total()).toBe("Total: 41.60 €");
  click("Remove Cup");
  expect(screen.getByRole("alert").textContent).toBe("Code needs 50.00 € or more");
  expect(total()).toBe("Total: 40.00 €");
  click("Add Cup");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(total()).toBe("Total: 41.60 €");
});
it("hidden: an unknown code, and an empty one", () => {
  render(<Shop products={PRODUCTS} />);
  click("Add Tea");
  code("NOPE");
  expect(screen.getByRole("alert").textContent).toBe("Unknown code");
  code("");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(total()).toBe("Total: 4.55 €");
});
it("hidden: the cart is kept, as far as it still fits", () => {
  const first = render(<Shop products={PRODUCTS} />);
  click("Add Tea", "Add Tea", "Add Tea", "Add Cup");
  first.unmount();
  render(<Shop products={[{ ...PRODUCTS[0]!, stock: 2 }, PRODUCTS[2]!]} />);
  expect(line("2 × Tea")).toBeTruthy();
  expect(total()).toBe("Total: 9.10 €");
});
it("hidden: a damaged saved cart is an empty one", () => {
  render(<Shop products={PRODUCTS} />);
  click("Add Tea");
  const keys = Object.keys(localStorage);
  expect(keys.length).toBeGreaterThan(0);
  cleanup();
  for (const broken of ["{", "null", "[1]", '"x"']) {
    for (const k of keys) localStorage.setItem(k, broken);
    render(<Shop products={PRODUCTS} />);
    expect(line("Your cart is empty")).toBeTruthy();
    cleanup();
  }
});
it("hidden: an order is sent once, then the cart is empty", async () => {
  let done = () => undefined as void;
  const onOrder = vi.fn(() => new Promise<void>((r) => { done = r; }));
  render(<Shop products={PRODUCTS} onOrder={onOrder} />);
  expect(button("Order").disabled).toBe(true);
  click("Add Tea", "Add Tea", "Add Cup");
  code("SAVE10");
  click("Order");
  expect(onOrder).toHaveBeenCalledWith({ items: [{ id: "tea", count: 2 }, { id: "cup", count: 1 }], total: 1899 });
  const sending = button("Sending…");
  expect(sending.disabled).toBe(true);
  expect(button("Add Tea").disabled).toBe(true);
  fireEvent.click(sending);
  expect(onOrder).toHaveBeenCalledTimes(1);
  await act(async () => done());
  expect(line("Thank you")).toBeTruthy();
  expect(line("Your cart is empty")).toBeTruthy();
  expect(total()).toBe("Total: 0.00 €");
});
it("hidden: a failed order keeps the cart and can be sent again", async () => {
  const onOrder = vi.fn().mockRejectedValueOnce(new Error("no")).mockResolvedValue(undefined);
  render(<Shop products={PRODUCTS} onOrder={onOrder} />);
  click("Add Cup", "Order");
  expect((await screen.findByRole("alert")).textContent).toBe("The order could not be sent");
  expect(line("1 × Cup")).toBeTruthy();
  await act(async () => click("Order"));
  expect(line("Thank you")).toBeTruthy();
  click("Add Tea");
  expect(line("Thank you")).toBeNull();
});
