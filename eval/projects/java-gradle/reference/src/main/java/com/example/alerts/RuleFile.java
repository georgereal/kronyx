package com.example.alerts;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.google.gson.JsonParser;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Reads rules from a JSON file. */
public final class RuleFile {
    private RuleFile() {
    }

    public static List<Rule> load(Path file) throws IOException {
        JsonElement root;
        try {
            root = JsonParser.parseString(Files.readString(file));
        } catch (JsonParseException e) {
            throw new IllegalArgumentException(file + " is not JSON: " + e.getMessage());
        }
        if (!root.isJsonObject() || !root.getAsJsonObject().has("rules") || !root.getAsJsonObject().get("rules").isJsonArray()) {
            throw new IllegalArgumentException(file + ": rules is missing");
        }
        JsonArray array = root.getAsJsonObject().getAsJsonArray("rules");
        List<Rule> rules = new ArrayList<>();
        for (int i = 0; i < array.size(); i++) {
            if (!array.get(i).isJsonObject()) throw wrong(i, "metric");
            rules.add(rule(i, array.get(i).getAsJsonObject()));
        }
        return rules;
    }

    private static Rule rule(int i, JsonObject json) {
        JsonElement metric = json.get("metric");
        if (metric == null || !metric.isJsonPrimitive() || !metric.getAsJsonPrimitive().isString() || metric.getAsString().isBlank()) throw wrong(i, "metric");
        boolean above = json.has("above");
        if (above == json.has("below")) throw wrong(i, "above/below");
        String side = above ? "above" : "below";
        JsonElement limit = json.get(side);
        if (!limit.isJsonPrimitive() || !limit.getAsJsonPrimitive().isNumber()) throw wrong(i, side);
        Rule.Level level = Rule.Level.WARN;
        if (json.has("level")) {
            try {
                level = Rule.Level.valueOf(json.get("level").getAsString().toUpperCase(Locale.ROOT));
            } catch (RuntimeException e) {
                throw wrong(i, "level");
            }
        }
        return new Rule(metric.getAsString(), above ? Rule.Direction.ABOVE : Rule.Direction.BELOW, limit.getAsDouble(), level);
    }

    private static IllegalArgumentException wrong(int i, String field) {
        return new IllegalArgumentException("rule " + (i + 1) + ": " + field);
    }
}
