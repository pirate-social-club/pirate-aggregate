import { randomUUID } from "node:crypto";
import { encodeAbiParameters, type Address, type Hex } from "viem";
import {
  DIRECTORY_TOPIC_CONFIGURATION_PUBLISHED,
  DIRECTORY_TOPIC_ORIGIN_CONFIGURED,
  type AdmittedDeploymentConfig,
} from "../../packages/core/deployments.ts";
import { AggregateError, insist } from "../../packages/core/identity.ts";
import { applyInitialSchema, createPool, type PgPool } from "../../packages/db/store.ts";

const ZERO_BYTES32: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";
const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";

/**
 * Encodes a genuine CommunityDirectoryV3 OriginConfigured + ConfigurationPublished log pair
 * matching the pinned ABI (OriginConfigured emitted first per CommunityDirectoryV3.sol:474-486).
 */
export function encodeDirectoryConfigPairLogs(input: {
  readonly communityId: Hex;
  readonly configRevision: bigint;
  readonly controller: Address;
  readonly publisher: Address;
  readonly operatorPayments?: Address;
  readonly learningRecords?: Address;
  readonly manifestSha256: Hex;
  readonly manifestUri: string;
  readonly originSha256: Hex | null;
  readonly originRevision: bigint;
  readonly controllerRevision: bigint;
}): {
  readonly origin: { readonly topic0: Hex; readonly topicsJson: readonly [Hex, Hex]; readonly dataHex: Hex };
  readonly config: { readonly topic0: Hex; readonly topicsJson: readonly [Hex, Hex]; readonly dataHex: Hex };
} {
  const communityId = input.communityId.toLowerCase() as Hex;
  const originData = encodeAbiParameters(
    [
      { name: "configurationRevision", type: "uint64" },
      {
        name: "origin",
        type: "tuple",
        components: [
          { name: "sha256Digest", type: "bytes32" },
          { name: "revision", type: "uint64" },
          { name: "controllerRevision", type: "uint64" },
        ],
      },
    ],
    [
      input.configRevision,
      {
        sha256Digest: input.originSha256 ?? ZERO_BYTES32,
        revision: input.originRevision,
        controllerRevision: input.controllerRevision,
      },
    ],
  );
  const configData = encodeAbiParameters(
    [
      { name: "revision", type: "uint64" },
      { name: "controller", type: "address" },
      { name: "publisher", type: "address" },
      { name: "operatorPayments", type: "address" },
      { name: "learningRecords", type: "address" },
      { name: "sha256Digest", type: "bytes32" },
      { name: "uri", type: "string" },
    ],
    [
      input.configRevision,
      input.controller,
      input.publisher,
      input.operatorPayments ?? ZERO_ADDRESS,
      input.learningRecords ?? ZERO_ADDRESS,
      input.manifestSha256,
      input.manifestUri,
    ],
  );
  return {
    origin: {
      topic0: DIRECTORY_TOPIC_ORIGIN_CONFIGURED,
      topicsJson: [DIRECTORY_TOPIC_ORIGIN_CONFIGURED, communityId],
      dataHex: originData,
    },
    config: {
      topic0: DIRECTORY_TOPIC_CONFIGURATION_PUBLISHED,
      topicsJson: [DIRECTORY_TOPIC_CONFIGURATION_PUBLISHED, communityId],
      dataHex: configData,
    },
  };
}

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
 * Test-only factory for an isolated low-block synthetic deployment (e.g. startBlock = 98n)
 * so decimal-boundary and synthetic block fixtures run against a real admitted start without
 * polluting the production-height 6343 test deployment.
 */
export function buildSyntheticLowStartDeployment(
  base6343: AdmittedDeploymentConfig,
  startBlock = 98n,
): AdmittedDeploymentConfig {
  return {
    ...base6343,
    deploymentId: "megaeth-6343-low-test",
    networkLabel: "Synthetic Low-Start MegaETH Testnet 6343",
    directory: { ...base6343.directory, deploymentBlock: startBlock },
    posts: { ...base6343.posts, deploymentBlock: startBlock },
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
