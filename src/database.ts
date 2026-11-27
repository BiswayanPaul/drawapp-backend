import { Pool, type QueryResultRow } from "pg";

// The HTTP API and the realtime persistence layer deliberately share one pool.
// This service is the only application process that talks to Postgres.
function createPool() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.warn("DATABASE_URL not set; database-backed features are unavailable.");
    return null;
  }

  const url = new URL(connectionString);
  const sslmode = url.searchParams.get("sslmode");
  // Managed Postgres providers often use a CA which isn't in Node's default
  // trust store. sslmode=require means encrypt, rather than reject the connection.
  url.searchParams.delete("sslmode");
  const pool = new Pool({
    connectionString: url.toString(),
    ssl: sslmode && sslmode !== "disable" ? { rejectUnauthorized: false } : undefined,
    max: 5,
    // Fail fast instead of hanging requests while the database is powered off.
    connectionTimeoutMillis: 10000,
  });
  // An idle client dropping (database restart, provider maintenance) emits this;
  // without a listener Node treats it as uncaught and the whole service exits.
  pool.on("error", (error) => console.error("[db] Idle client error", error));
  return pool;
}

const pool = createPool();

export function databaseAvailable() {
  return pool !== null;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  values: unknown[] = []
) {
  if (!pool) throw new Error("DATABASE_URL is not configured");
  return pool.query<T>(text, values);
}

// Errors meaning Postgres couldn't be reached at all (powered off, DNS gone,
// network), as opposed to a bad query. Callers report these as 503s.
const UNREACHABLE_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "57P01", // admin_shutdown
  "57P03", // cannot_connect_now
]);

export function isDatabaseUnavailable(error: unknown) {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  return (
    (!!code && UNREACHABLE_CODES.has(code)) ||
    /DATABASE_URL is not configured|timeout exceeded when trying to connect|Connection terminated/i.test(
      message ?? ""
    )
  );
}

export const DATABASE_UNAVAILABLE_MESSAGE =
  "The database is offline right now, so sign-in and rooms are unavailable. Please try again in a few minutes.";

export async function databaseReachable() {
  if (!pool) return false;
  try {
    await pool.query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}
