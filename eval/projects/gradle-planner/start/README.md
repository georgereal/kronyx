# planner

Plans the steps of a job.

    ./gradlew run --args="job.txt"

A line of the file is a step: its name, its minutes, and the steps it waits for, for example `paint 30 after sand,wash`.
