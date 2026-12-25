import { randomUUID } from "node:crypto";
import type { AdmittedDeploymentConfig } from "../../packages/core/deployments.ts";
import { AggregateError, insist } from "../../packages/core/identity.ts";
import { applyInitialSchema, createPool, type PgPool } from "../../packages/db/store.ts";

/**
 * Test-only factory for simulated 4326 deployments. Never imported by production code
 * under packages/ so production 6343 guards cannot be relaxed.
 */
export function buildSimulated4326Deployment(
  base6343: AdmittedDeploymentConfig,
): AdmittedDeploymentConfig {
  return {
    ...base6343,
    deploymentId: "megaeth-4326-test",
    networkLabel: "Simulated MegaETH 4326",
    isTestnet: false,
    chainId: 4326,
  };
}

/**
 * Validates that a DATABASE_URL explicitly targets a disposable test database
 * (database name ending with _test and explicit opt-in env), creates an isolated
 * per-run schema (never touching public), and returns a scoped pool plus cleanup.
 */
export async function openIsolatedTestDatabase(
  connectionString: string | undefined,
  allowEnv = process.env.PIRATE_AGGREGATE_TEST_SCHEMA_ALLOWED,
): Promise<{
  readonly schemaName: string;
  readonly pool: PgPool;
  readonly adminPool: PgPool;
  readonly close: () => Promise<void>;
}> {
  insist(
    typeof connectionString === "string" && connectionString.length > 0,
    "test_database_url_required",
    "DATABASE_URL is required for integration tests",
  );
  insist(
    allowEnv === "1",
    "test_database_opt_in_required",
    "Set PIRATE_AGGREGATE_TEST_SCHEMA_ALLOWED=1 to run PostgreSQL integration tests",
  );

  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new AggregateError("invalid_test_database_url", "Invalid DATABASE_URL");
  }
  const dbName = parsed.pathname.replace(/^\//, "");
  insist(
    /^[a-z0-9_]+_test$/.test(dbName),
    "unqualified_test_database",
    `Refusing to run integration tests against non-_test database "${dbName}"`,
  );

  const schemaName = `test_run_${randomUUID().replace(/-/g, "")}`;
  const adminPool = createPool(connectionString);
  await adminPool.query(`CREATE SCHEMA ${schemaName}`);
  const pool = createPool(connectionString, schemaName);

  try {
    await applyInitialSchema(pool);
  } catch (error) {
    await pool.end().catch(() => {});
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
    await adminPool.end().catch(() => {});
    throw error;
  }

  return {
    schemaName,
    pool,
    adminPool,
    close: async () => {
      await pool.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
      await adminPool.end();
    },
  };
}
