class Clock {
    /** Minutes as hours and minutes. */
    static String of(int minutes) {
        return minutes / 60 + ":" + minutes % 60;
    }
}
