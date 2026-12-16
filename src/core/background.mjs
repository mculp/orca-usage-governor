import { parentPort, workerData } from 'node:worker_threads';
import { recordHookProvenance } from './launch-hook.mjs';
import { status, savingsSummary } from './status.mjs';
import { runSavingsReport } from './savings.mjs';

const { operation, input } = workerData;
if (operation === 'recordLaunchHook') parentPort.postMessage(recordHookProvenance(input));
else if (operation === 'snapshot') parentPort.postMessage(await status({ config: input }));
else parentPort.postMessage(savingsSummary((await runSavingsReport(['--json'], { config: input })).result));
