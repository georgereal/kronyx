package maze;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.List;

public class Maze {
    private static final int[][] MOVES = {{0, 1}, {1, 0}, {0, -1}, {-1, 0}};
    private final char[][] cells;
    private final int[][] steps;

    Maze(List<String> rows) {
        cells = new char[rows.size()][];
        steps = new int[rows.size()][];
        for (int r = 0; r < rows.size(); r++) {
            cells[r] = rows.get(r).toCharArray();
            steps[r] = new int[cells[r].length];
            java.util.Arrays.fill(steps[r], -1);
        }
    }

    int[] find(char wanted) {
        for (int r = 0; r < cells.length; r++) {
            for (int c = 0; c < cells[r].length; c++) {
                if (cells[r][c] == wanted) {
                    return new int[] {r, c};
                }
            }
        }
        return null;
    }

    void walk(int[] from) {
        Deque<int[]> open = new ArrayDeque<>();
        steps[from[0]][from[1]] = 0;
        open.add(from);
        while (!open.isEmpty()) {
            int[] at = open.poll();
            int here = steps[at[0]][at[1]];
            for (int[] move : MOVES) {
                int r = at[0] + move[0];
                int c = at[1] + move[1];
                if (isFree(r, c) && steps[r][c] < 0) {
                    steps[r][c] = here + 1;
                    open.add(new int[] {r, c});
                }
            }
        }
    }

    boolean isFree(int r, int c) {
        if (r < 0 || r >= cells.length || c < 0 || c >= cells[r].length) {
            return false;
        }
        return cells[r][c] != '#';
    }

    int reached() {
        int n = 0;
        for (int[] row : steps) {
            for (int s : row) {
                if (s >= 0) {
                    n++;
                }
            }
        }
        return n;
    }

    public static void main(String[] args) throws Exception {
        Maze maze = new Maze(Files.readAllLines(Path.of(args[0])));
        int[] start = maze.find('S');
        int[] exit = maze.find('E');
        if (start == null || exit == null) {
            System.err.println("The maze needs an S and an E.");
            System.exit(2);
        }
        maze.walk(start);
        int far = maze.steps[exit[0]][exit[1]];
        if (far < 0) {
            System.out.println("No way out.");
        } else {
            System.out.println("Shortest way: " + far + " steps");
        }
        System.out.println("Cells reached: " + maze.reached());
    }
}
