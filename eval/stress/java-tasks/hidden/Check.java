public class Check {
    public static void main(String[] a) {
        switch (a[0]) {
            case "names" -> System.out.println(Names.initials("ada lovelace") + " " + Names.initials("Alan Mathison Turing"));
            case "cart" -> System.out.println(Cart.total(new int[] {5, 7}, new int[] {2, 3}) + " " + Cart.total(new int[] {4}, new int[] {1}) + " " + Cart.total(new int[0], new int[0]));
            case "clock" -> System.out.println(Clock.of(65) + " " + Clock.of(130) + " " + Clock.of(60));
            case "temperature" -> System.out.println(Math.round(Temperature.toFahrenheit(100)) + " " + Math.round(Temperature.toFahrenheit(-40)) + " " + Math.round(Temperature.toCelsius(212)));
            default -> System.out.println(Greeting.of("Ada") + "|" + Greeting.of(""));
        }
    }
}
