import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProductList } from "./ProductList";
import type { Product } from "./products";

afterEach(cleanup);

const PRODUCTS: Product[] = [
  { id: "p1", name: "Teapot", category: "Kitchen", price: 2450 },
  { id: "p2", name: "Lamp", category: "Living", price: 3900 },
];

describe("ProductList", () => {
  it("shows each product with its price", () => {
    render(<ProductList products={PRODUCTS} />);
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual(["Teapot 24.50 €", "Lamp 39.00 €"]);
  });
});
