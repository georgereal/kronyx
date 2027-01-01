export interface Product {
  id: string;
  name: string;
  /** In cents. */
  price: number;
  stock: number;
}

/** How many of each product, by id. */
export type Cart = Readonly<Record<string, number>>;

export function add(cart: Cart, product: Product): Cart {
  return setCount(cart, product, (cart[product.id] ?? 0) + 1);
}

/** At most what is in stock; with 0 the product leaves the cart. */
export function setCount(cart: Cart, product: Product, count: number): Cart {
  const { [product.id]: _, ...rest } = cart;
  const n = Math.min(product.stock, Math.max(0, count));
  return n ? { ...cart, [product.id]: n } : rest;
}

export function total(cart: Cart, products: readonly Product[]): number {
  return products.reduce((sum, p) => sum + p.price * (cart[p.id] ?? 0), 0);
}

const CODES: Readonly<Record<string, { percent: number; from: number }>> = {
  SAVE10: { percent: 10, from: 0 },
  SAVE20: { percent: 20, from: 5000 },
};

/** What a code takes off, in cents, or why it does not. */
export function discount(code: string, sum: number): { off: number } | { error: string } {
  const found = CODES[code.trim().toUpperCase()];
  if (!found) return { error: "Unknown code" };
  if (sum < found.from) return { error: "Code needs 50.00 € or more" };
  return { off: Math.round((sum * found.percent) / 100) };
}

const KEY = "cart";

/** The saved cart, as far as the products and their stock still allow it. */
export function loadCart(products: readonly Product[]): Cart {
  let saved: unknown;
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? "{}");
  } catch {
    return {};
  }
  if (!saved || typeof saved !== "object") return {};
  return products.reduce<Cart>((cart, p) => {
    const n = (saved as Record<string, unknown>)[p.id];
    return typeof n === "number" && Number.isInteger(n) ? setCount(cart, p, n) : cart;
  }, {});
}

export function saveCart(cart: Cart): void {
  localStorage.setItem(KEY, JSON.stringify(cart));
}
