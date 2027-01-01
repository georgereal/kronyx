package com.example.durations;

public final class Main {
    private Main() {
    }

    public static void main(String[] args) {
        for (String arg : args) System.out.println(Durations.format(Long.parseLong(arg)));
    }
}
