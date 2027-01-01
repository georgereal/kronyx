package com.example.warehouse;

public final class StockReport {
    private StockReport() {
    }

    public static String render(Warehouse warehouse) {
        StringBuilder out = new StringBuilder();
        for (String sku : warehouse.skus()) {
            out.append(String.format("%-10s %5d", sku, warehouse.stock(sku))).append('\n');
        }
        return out.toString();
    }
}
