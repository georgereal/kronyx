class Greeting {
    static String of(String name) {
        return name.isEmpty() ? "Hello!" : "Hello, " + name + "!";
    }
}
