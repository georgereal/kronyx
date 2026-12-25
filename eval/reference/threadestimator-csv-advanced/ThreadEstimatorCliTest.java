package com.threadestimator;

import static org.junit.jupiter.api.Assertions.*;
import java.io.*;
import java.nio.file.*;
import org.junit.jupiter.api.Test;

class ThreadEstimatorCliTest {
    private String[] run(String... args) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream(), err = new ByteArrayOutputStream();
        int code = ThreadEstimator.run(args, new PrintStream(out), new PrintStream(err));
        return new String[] { out.toString(), err.toString(), String.valueOf(code) };
    }
    private String csv(String body) throws Exception {
        Path p = Files.createTempFile("t", ".csv"); Files.writeString(p, "githuburl,reponame,filesize\n" + body); return p.toString();
    }
    @Test void dedupeKeepsFirst() throws Exception {
        String[] r = run(csv("u1,a,1\nu1,b,2\n"));
        assertTrue(r[0].contains(",a,") && !r[0].contains(",b,")); assertTrue(r[1].contains("1 duplicate"));
    }
    @Test void sortBySizeDescending() throws Exception {
        String[] r = run(csv("u1,a,1\nu2,b,2KB\n"), "--sort=size");
        assertTrue(r[0].indexOf(",b,") < r[0].indexOf(",a,"));
    }
    @Test void topKeepsFirstN() throws Exception {
        assertTrue(run(csv("u1,a,1\nu2,b,2\n"), "--top=1")[0].startsWith("[a]"));
    }
    @Test void malformedRowIsSkipped() throws Exception {
        String[] r = run(csv("u1,a,oops\n"));
        assertEquals("2", r[2]); assertTrue(r[1].contains("oops"));
    }
}
