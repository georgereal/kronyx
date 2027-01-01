class Names {
    /** The first letters of a name. */
    static String initials(String name) {
        StringBuilder out = new StringBuilder();
        for (String part : name.split(" ")) {
            out.append(Character.toUpperCase(part.charAt(0)));
        }
        return out.toString();
    }
}
