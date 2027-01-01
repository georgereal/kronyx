import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ProductList } from "./ProductList";
import type { Product } from "./products";

afterEach(cleanup);

const P = (id: string, name: string, category: string, price: number): Product => ({ id, name, category, price });
const SHOP = [P("a", "Desk lamp", "Light", 3900), P("b", "tea towel", "Kitchen", 800), P("c", "Teapot", "Kitchen", 2450), P("d", "Candle", "Light", 800), P("e", "Chair", "Furniture", 8900)];
const names = () => screen.queryAllByRole("listitem").map((li) => li.querySelector("span")?.textContent ?? li.textContent);
const status = () => screen.getByRole("status").textContent?.replace(/\s+/g, " ").trim();
const search = (value: string) => fireEvent.change(screen.getByLabelText(/^Search/), { target: { value } });
const tick = (name: string) => fireEvent.click(screen.getByRole("checkbox", { name }));
const sortBy = (name: string) => {
  const option = screen.getByRole<HTMLOptionElement>("option", { name });
  fireEvent.change(screen.getByLabelText(/^Sort by/), { target: { value: option.value } });
};

describe("hidden", () => {
  it("search ignores case and blanks at the ends", () => {
    render(<ProductList products={SHOP} />);
    search("  TEA ");
    expect(names()).toEqual(["tea towel", "Teapot"]);
    search("k la");
    expect(names()).toEqual(["Desk lamp"]);
  });
  it("a search of blanks shows everything", () => {
    render(<ProductList products={SHOP} />);
    search("   ");
    expect(names()).toHaveLength(5);
  });
  it("each category has one checkbox, in the order they come up", () => {
    render(<ProductList products={SHOP} />);
    expect(screen.getAllByRole("checkbox").map((c) => (c as HTMLInputElement).labels?.[0]?.textContent?.trim())).toEqual(["Light", "Kitchen", "Furniture"]);
  });
  it("several categories count together, none means all", () => {
    render(<ProductList products={SHOP} />);
    tick("Light");
    expect(names()).toEqual(["Desk lamp", "Candle"]);
    tick("Furniture");
    expect(names()).toEqual(["Desk lamp", "Candle", "Chair"]);
    tick("Light");
    tick("Furniture");
    expect(names()).toHaveLength(5);
  });
  it("search and categories both apply", () => {
    render(<ProductList products={SHOP} />);
    tick("Light");
    search("c");
    expect(names()).toEqual(["Candle"]);
    expect(status()).toBe("1 of 5 products");
  });
  it("sorts by price in both directions, the same price by name", () => {
    render(<ProductList products={SHOP} />);
    sortBy("Price");
    expect(names()).toEqual(["Candle", "tea towel", "Teapot", "Desk lamp", "Chair"]);
    sortBy("Price, highest first");
    expect(names()).toEqual(["Chair", "Desk lamp", "Teapot", "Candle", "tea towel"]);
    sortBy("Given order");
    expect(names()).toEqual(SHOP.map((p) => p.name));
  });
  it("says when nothing fits, and Reset leaves the sorting", () => {
    render(<ProductList products={SHOP} />);
    expect(screen.queryByRole("button", { name: "Reset" })).toBeNull();
    sortBy("Price, highest first");
    tick("Furniture");
    search("lamp");
    expect(status()).toBe("0 of 5 products");
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByText("No products found")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(names()).toEqual(["Chair", "Desk lamp", "Teapot", "Candle", "tea towel"]);
    expect(screen.getAllByRole("checkbox").some((c) => (c as HTMLInputElement).checked)).toBe(false);
    expect((screen.getByLabelText(/^Search/) as HTMLInputElement).value).toBe("");
  });
  it("never changes the products it is given", () => {
    const given = Object.freeze([...SHOP]) as Product[];
    render(<ProductList products={given} />);
    sortBy("Name");
    expect(given.map((p) => p.id)).toEqual(["a", "b", "c", "d", "e"]);
  });
  it("other products are shown, and a category they lack no longer counts", () => {
    const { rerender } = render(<ProductList products={SHOP} />);
    tick("Furniture");
    rerender(<ProductList products={[P("x", "Spoon", "Kitchen", 300), P("y", "Bulb", "Light", 500)]} />);
    expect(names()).toEqual(["Spoon", "Bulb"]);
    expect(status()).toBe("2 of 2 products");
  });
});
