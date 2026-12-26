import type { PgClient, PgPool } from "../db/store.ts";

const guarded = new WeakSet<PgPool>();
const watched = new WeakSet<PgClient>();
const broken = new WeakSet<PgClient>();

export function guardPool(pool: PgPool) {
  if (guarded.has(pool)) return;
  guarded.add(pool);
  // pg discards failed idle connections and emits the underlying error on
  // the pool. Do not expose its diagnostics or let the event kill the server.
  pool.on("error", () => {});
  pool.on("acquire", client => {
    if (watched.has(client)) return;
    watched.add(client);
    client.on("error", () => { broken.add(client); });
  });
}

// A checked-out client can fail between queries, including during blob I/O.
// Refuse its result and evict the connection even if no query rejected.
export async function transaction<T>(pool: PgPool, mode: "reader" | "writer",
  work: (client: PgClient) => Promise<T>) {
  const client = await pool.connect();
  function checkConnection() {
    if (broken.has(client)) throw new Error("Database unavailable");
  }
  try {
    checkConnection();
    await client.query(mode === "reader"
      ? "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY"
      : "BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = await work(client);
    checkConnection();
    await client.query("COMMIT");
    checkConnection();
    return result;
  } catch (error) {
    if (!broken.has(client)) await client.query("ROLLBACK").catch(() => broken.add(client));
    throw error;
  } finally {
    client.release(broken.has(client));
  }
}
