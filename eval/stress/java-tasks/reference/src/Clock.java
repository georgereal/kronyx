class Clock {
    /** Minutes as hours and minutes. */
    static String of(int minutes) {
        return String.format("%d:%02d", minutes / 60, minutes % 60);
    }
}
