package sums;

import java.util.ArrayList;
import java.util.List;

/** Cuts a text into numbers, names and signs. */
class Scanner {
    private final String text;

    Scanner(String text) {
        this.text = text;
    }

    List<String> tokens() {
        List<String> out = new ArrayList<>();
        int i = 0;
        while (i < text.length()) {
            char c = text.charAt(i);
            if (Character.isWhitespace(c)) {
                i++;
                continue;
            }
            int from = i;
            if (Character.isDigit(c)) {
                while (i < text.length() && (Character.isDigit(text.charAt(i)) || text.charAt(i) == '.')) {
                    i++;
                }
            } else if (Character.isLetter(c)) {
                while (i < text.length() && Character.isLetterOrDigit(text.charAt(i))) {
                    i++;
                }
            } else if ("+-*/%^()".indexOf(c) >= 0) {
                i++;
            } else {
                throw new IllegalArgumentException("cannot read " + c);
            }
            out.add(text.substring(from, i));
        }
        return out;
    }
}
