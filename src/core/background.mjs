import { parentPort, workerData } from 'node:worker_threads';
import { status, savingsSummary } from './status.mjs';
import { runSavingsReport } from './savings.mjs';

const { operation, config } = workerData;
if (operation === 'snapshot') parentPort.postMessage(await status({ config }));
else parentPort.postMessage(savingsSummary((await runSavingsReport(['--json'], { config })).result));
