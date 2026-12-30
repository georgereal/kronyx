# queue

Runs asynchronous jobs in order.

    const queue = new Queue();
    const page = await queue.add(() => fetchPage(1));

`npm test` builds the sources into `dist/` and runs the tests there.
