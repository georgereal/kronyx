import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProductList } from "./ProductList";
import type { Product } from "./products";

afterEach(cleanup);

const PRODUCTS: Product[] = [
  { id: "p1", name: "Teapot", category: "Kitchen", price: 2450 },
  { id: "p2", name: "Lamp", category: "Living", price: 3900 },
  { id: "p3", name: "Pan", category: "Kitchen", price: 2450 },
];
const names = () => screen.queryAllByRole("listitem").map((li) => li.firstChild?.textContent);

describe("ProductList", () => {
  it("shows each product with its price", () => {
    render(<ProductList products={PRODUCTS.slice(0, 2)} />);
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual(["Teapot 24.50 €", "Lamp 39.00 €"]);
  });
  it("searches by name", () => {
    render(<ProductList products={PRODUCTS} />);
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: " PA " } });
    expect(names()).toEqual(["Pan"]);
  });
  it("leaves the ticked categories", () => {
    render(<ProductList products={PRODUCTS} />);
    fireEvent.click(screen.getByLabelText("Living"));
    expect(names()).toEqual(["Lamp"]);
  });
  it("sorts by price, then by name", () => {
    render(<ProductList products={PRODUCTS} />);
    fireEvent.change(screen.getByLabelText("Sort by"), { target: { value: "price" } });
    expect(names()).toEqual(["Pan", "Teapot", "Lamp"]);
  });
  it("counts, and resets when nothing is found", () => {
    render(<ProductList products={PRODUCTS} />);
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "sofa" } });
    expect(screen.getByRole("status").textContent).toBe("0 of 3 products");
    fireEvent.click(screen.getByText("Reset"));
    expect(screen.getByRole("status").textContent).toBe("3 of 3 products");
  });
  it("forgets a category the new products do not have", () => {
    const { rerender } = render(<ProductList products={PRODUCTS} />);
    fireEvent.click(screen.getByLabelText("Living"));
    rerender(<ProductList products={[PRODUCTS[0]!]} />);
    expect(names()).toEqual(["Teapot"]);
  });
});
