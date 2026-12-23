// pg-pool's end() resolves as soon as it has asked each client to close, before the sockets have closed
// (its _remove calls client.end() without waiting, then the end callback runs once _clients is empty).
// A test that then stops its own PostgreSQL can reach a connection that is still open: the server sends
// "terminating connection due to administrator command" (57P01), the pool has no error listener, and the
// test fails after all its checks passed. Seen on slow CI runners only (P1a, 16 to 19 Dec).
// endPools waits until every client of every pool has really closed, so stopping the server is safe.
export async function endPools(...pools) {
  await Promise.all(pools.filter(Boolean).map(pool => {
    const open = pool.totalCount;
    const closed = new Promise(resolve => {
      let removed = 0;
      if (open === 0) resolve();
      pool.on("remove", () => { removed += 1; if (removed === open) resolve(); });
    });
    return pool.end().then(() => closed);
  }));
}
