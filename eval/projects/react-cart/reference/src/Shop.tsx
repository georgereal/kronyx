import { useEffect, useState } from "react";
import { add, discount, loadCart, saveCart, setCount, total, type Cart, type Product } from "./cart";
import { formatPrice } from "./money";

export interface Order {
  items: { id: string; count: number }[];
  total: number;
}

interface Props {
  products: readonly Product[];
  onOrder?: (order: Order) => Promise<void>;
}

export function Shop({ products, onOrder }: Props) {
  const [cart, setCart] = useState<Cart>(() => loadCart(products));
  const [typed, setTyped] = useState("");
  const [code, setCode] = useState<string>();
  const [state, setState] = useState<"open" | "sending" | "done" | "failed">("open");
  useEffect(() => saveCart(cart), [cart]);

  const inCart = products.filter((p) => cart[p.id]);
  const sum = total(cart, products);
  const answer = code === undefined ? undefined : discount(code, sum);
  const due = sum - (answer && "off" in answer ? answer.off : 0);
  const change = (next: (now: Cart) => Cart) => {
    setCart(next);
    setState("open");
  };
  const order = async () => {
    setState("sending");
    try {
      await onOrder?.({ items: inCart.map((p) => ({ id: p.id, count: cart[p.id]! })), total: due });
      setCart({});
      setCode(undefined);
      setTyped("");
      setState("done");
    } catch {
      setState("failed");
    }
  };

  return (
    <main>
      <ul aria-label="Products">
        {products.map((p) => (
          <li key={p.id}>
            {p.name} {formatPrice(p.price)}{" "}
            <button type="button" disabled={state === "sending" || (cart[p.id] ?? 0) >= p.stock} onClick={() => change((now) => add(now, p))}>
              Add {p.name}
            </button>
          </li>
        ))}
      </ul>
      {inCart.length ? (
        <ul aria-label="Cart">
          {inCart.map((p) => (
            <li key={p.id}>
              <span>{`${cart[p.id]} × ${p.name}`}</span>
              <button type="button" disabled={state === "sending"} onClick={() => change((now) => setCount(now, p, (now[p.id] ?? 0) - 1))}>
                Less {p.name}
              </button>
              <button type="button" disabled={state === "sending"} onClick={() => change((now) => setCount(now, p, 0))}>
                Remove {p.name}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p>Your cart is empty</p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setCode(typed.trim() ? typed : undefined);
        }}
      >
        <label>
          Code <input value={typed} onChange={(e) => setTyped(e.target.value)} />
        </label>
        <button type="submit">Apply</button>
      </form>
      {answer && ("error" in answer ? <p role="alert">{answer.error}</p> : <p>Discount: {formatPrice(answer.off)}</p>)}
      <p role="status">Total: {formatPrice(due)}</p>
      <button type="button" disabled={!inCart.length || state === "sending"} onClick={order}>
        {state === "sending" ? "Sending…" : "Order"}
      </button>
      {state === "done" && <p>Thank you</p>}
      {state === "failed" && <p role="alert">The order could not be sent</p>}
    </main>
  );
}
