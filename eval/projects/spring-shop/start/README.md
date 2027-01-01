# shop

Takes orders over HTTP. Everything is kept in memory.

    POST /orders        {"items":[{"sku":"pen","quantity":2}]}
    GET  /orders/{id}
    GET  /stock/{sku}
