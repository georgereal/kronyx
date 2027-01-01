package com.example.warehouse;

public final class StockReport {
    private StockReport() {
    }

    public static String render(Warehouse warehouse) {
        StringBuilder out = new StringBuilder();
        for (String sku : warehouse.skus()) {
            int reserved = warehouse.stock(sku) - warehouse.available(sku);
            out.append(String.format("%-10s %5d", sku, warehouse.stock(sku)));
            if (reserved > 0) out.append(" (").append(reserved).append(" reserved)");
            out.append('\n');
        }
        return out.toString();
    }
}
