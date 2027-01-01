import { useState } from "react";
import { formatPrice } from "./money";
import type { Product } from "./products";

interface Props {
  products: readonly Product[];
}

const byName = (a: Product, b: Product) => a.name.localeCompare(b.name);
const ORDERS = {
  given: { label: "Given order", compare: undefined },
  name: { label: "Name", compare: byName },
  price: { label: "Price", compare: (a: Product, b: Product) => a.price - b.price || byName(a, b) },
  highest: { label: "Price, highest first", compare: (a: Product, b: Product) => b.price - a.price || byName(a, b) },
};
type Order = keyof typeof ORDERS;

export function ProductList({ products }: Props) {
  const [search, setSearch] = useState("");
  const [ticked, setTicked] = useState<readonly string[]>([]);
  const [order, setOrder] = useState<Order>("given");

  const categories = [...new Set(products.map((p) => p.category))];
  const chosen = ticked.filter((c) => categories.includes(c));
  const text = search.trim().toLowerCase();
  const found = products.filter((p) => p.name.toLowerCase().includes(text) && (!chosen.length || chosen.includes(p.category)));
  const compare = ORDERS[order].compare;
  const shown = compare ? [...found].sort(compare) : found;

  const toggle = (category: string) => setTicked((now) => (now.includes(category) ? now.filter((c) => c !== category) : [...now, category]));
  const reset = () => {
    setSearch("");
    setTicked([]);
  };

  return (
    <section>
      <h2>Products</h2>
      <label>
        Search <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} />
      </label>
      <fieldset>
        <legend>Categories</legend>
        {categories.map((c) => (
          <label key={c}>
            <input type="checkbox" checked={chosen.includes(c)} onChange={() => toggle(c)} /> {c}
          </label>
        ))}
      </fieldset>
      <label>
        Sort by{" "}
        <select value={order} onChange={(e) => setOrder(e.target.value as Order)}>
          {Object.entries(ORDERS).map(([key, { label }]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <p role="status">
        {shown.length} of {products.length} products
      </p>
      {shown.length ? (
        <ul>
          {shown.map((p) => (
            <li key={p.id}>
              <span>{p.name}</span> <span>{formatPrice(p.price)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <div>
          <p>No products found</p>
          <button type="button" onClick={reset}>
            Reset
          </button>
        </div>
      )}
    </section>
  );
}
