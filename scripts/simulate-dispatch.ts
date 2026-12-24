import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  loadSimulatorTestEnv,
  parseSimulatorArgs,
  readDevDbBusinessCounts,
} from './simulator/sim-config.js';
import { runRequestedScenarios } from './simulator/sim-scenarios.js';

export async function runSimulatorCli(argv: ReadonlyArray<string>): Promise<number> {
  const cli = parseSimulatorArgs(argv);
  const { testDbUrl, devDbUrl, testRedis } = loadSimulatorTestEnv();

  const beforeDev = await readDevDbBusinessCounts(devDbUrl);
  const { ok, reports } = await runRequestedScenarios(cli, testDbUrl, testRedis.url);
  const afterDev = await readDevDbBusinessCounts(devDbUrl);

  const devStatus =
    beforeDev.status === 'skipped' || afterDev.status === 'skipped'
      ? `skipped (${beforeDev.reason ?? afterDev.reason ?? 'unavailable'})`
      : beforeDev.users === afterDev.users &&
          beforeDev.orders === afterDev.orders &&
          beforeDev.offers === afterDev.offers
        ? 'verified_unchanged'
        : 'MODIFIED_ALERT';

  for (const r of reports) {
    process.stdout.write(
      `Scenario ${r.scenario} (smoke=${String(r.smoke)}, seed=${String(r.seed)}): ${
        r.evaluation.ok ? 'PASS' : `FAIL [${r.evaluation.failures.join(', ')}]`
      } | delivered=${String(r.db.ordersDelivered)}/${String(r.db.ordersCreated)} | duration=${String(r.durationMs)}ms | artifact=${r.artifactPath ?? 'none'}\n`,
    );
  }
  process.stdout.write(`Development DB check: ${devStatus}\n`);

  const devSafe = devStatus !== 'MODIFIED_ALERT';
  return ok && devSafe ? 0 : 1;
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  runSimulatorCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `Simulator failed: ${err instanceof Error ? err.message : 'Unknown error'}\n`,
      );
      process.exitCode = 1;
    });
}
