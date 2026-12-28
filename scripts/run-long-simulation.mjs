import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const rawArgs = process.argv.slice(2);
const args = Object.fromEntries(
    rawArgs.map((a) => {
        const clean = a.replace(/^--/, '');
        const eq = clean.indexOf('=');
        return eq === -1 ? [clean, 'true'] : [clean.slice(0, eq), clean.slice(eq + 1)];
    })
);

const mode = args.mode === 'real' ? 'real' : 'fast';
const minutes = Number(args.minutes || args['virtual-minutes'] || (mode === 'real' ? 30 : 60));
const seed = Number(args.seed || 20261223);
const strictHotP95Ms = Number(args['strict-hot-ms'] || 0.75);
const strictIdleCronP95Ms = Number(args['strict-cron-ms'] || 0.25);
const strictJsP95Ms = Number(args['strict-js-ms'] || 1.5);
const strictWriteJsP95Ms = Number(args['strict-write-js-ms'] || 3.5);
const workerdColdRestarts = args['no-workerd'] ? 0 : Number(args['workerd-restarts'] || 5);
const enforceGates = args['enforce'] === 'true' || args['enforce'] === '1';

const outDir = path.resolve('tests/.run/sim');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'long-business-sim.mjs');

await esbuild.build({
    entryPoints: ['tests/simulations/long-business-sim.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: outFile,
    external: ['@cloudflare/workers-types', 'node:*', 'playwright', 'miniflare'],
    logLevel: 'warning'
});

const simMod = await import(pathToFileURL(outFile).href);

console.log(`\n🚀 Starting Walnut Edge CMS Long Business + Cold-Start Simulation`);
console.log(`   Mode: ${mode} | Duration: ${minutes} simulated min | Seed: ${seed}`);
console.log(
    `   Extreme Gates: IdleCron/QuickP95 <= ${strictIdleCronP95Ms}ms | HotP95 <= ${strictHotP95Ms}ms | ReadJS-P95 <= ${strictJsP95Ms}ms | WriteJS-P95 <= ${strictWriteJsP95Ms}ms\n`
);

const report = await simMod.runLongBusinessSimulation({
    mode,
    minutes,
    seed,
    workerdColdRestarts,
    strictHotP95Ms,
    strictIdleCronP95Ms,
    strictJsP95Ms,
    strictWriteJsP95Ms,
    onProgress: (line) => console.log(`   ${line}`)
});

console.log('\n📦 Dataset Scale:');
console.log(
    `   Articles=${report.datasetCounts.articles} | Pages=${report.datasetCounts.pages} | Micros=${report.datasetCounts.micros} | DatasetItems=${report.datasetCounts.datasetItems} | Media=${report.datasetCounts.media} | InitialRoutes=${report.datasetCounts.siteRoutes}`
);

console.log('\n⏱️ Cron, Cold-Start & Memory Summary:');
console.log(
    `   TotalOps=${report.totalOperations} | CronTicks=${report.cronSummary.totalTicks} (Idle=${report.cronSummary.idleTicks}, 1-SQL=${(report.cronSummary.idleOneSqlRatio * 100).toFixed(1)}%, Active=${report.cronSummary.activeTicks}, BackoffTicks=${report.cronSummary.backoffEventsObserved})`
);
console.log(
    `   ColdStarts: IsolateEvictions=${report.coldStartSummary.isolateEvictions} (FirstHits: visitor=${report.coldStartSummary.coldFirstHitModes.visitor}, admin=${report.coldStartSummary.coldFirstHitModes.admin}, cron=${report.coldStartSummary.coldFirstHitModes.cron}) | V8EntryBoots=${report.coldStartSummary.v8EntryBoots} | WorkerdRestarts=${report.coldStartSummary.workerdRestarts}${report.coldStartSummary.workerdSkippedReason ? ` (skipped: ${report.coldStartSummary.workerdSkippedReason})` : ''}`
);
console.log(
    `   Queue & Tasks: Burst=${report.queueSummary.burstCompleted}/${report.queueSummary.burstQueued} (Tick1=${report.queueSummary.burstTick1Dispatched}, Tick2=${report.queueSummary.burstTick2Dispatched}, Drained=${report.queueSummary.queueAllDrained}) | ZombiesRecovered=${report.queueSummary.zombiesRecovered} | ExpiredPurged=${report.queueSummary.expiredMediaPurged} | Calibrated=${report.queueSummary.storageCalibrated}`
);
console.log(
    `   RSS: initial=${report.memory.initialRssMb.toFixed(1)}MB -> final=${report.memory.finalRssMb.toFixed(1)}MB (delta=${report.memory.deltaRssMb >= 0 ? '+' : ''}${report.memory.deltaRssMb.toFixed(1)}MB, peak=${report.memory.peakRssMb.toFixed(1)}MB) | Wall=${(report.wallElapsedMs / 1000).toFixed(2)}s`
);

console.log('\n📊 Latency & CPU Breakdown (ms):');
console.log(
    '   ' +
    'Scenario'.padEnd(28) +
    'Count'.padStart(7) +
    'P50'.padStart(9) +
    'P90'.padStart(9) +
    'P95'.padStart(9) +
    'P99'.padStart(9) +
    'Max'.padStart(9) +
    'P95-JS'.padStart(9) +
    'AvgR'.padStart(7) +
    'AvgW'.padStart(7)
);
for (const [name, m] of Object.entries(report.metrics)) {
    if (!m || m.count === 0) continue;
    console.log(
        '   ' +
        name.padEnd(28) +
        String(m.count).padStart(7) +
        m.p50.toFixed(3).padStart(9) +
        m.p90.toFixed(3).padStart(9) +
        m.p95.toFixed(3).padStart(9) +
        m.p99.toFixed(3).padStart(9) +
        m.max.toFixed(3).padStart(9) +
        m.p95JsCpu.toFixed(3).padStart(9) +
        m.avgReads.toFixed(1).padStart(7) +
        m.avgWrites.toFixed(1).padStart(7)
    );
}

if (report.thresholdFailures.length > 0) {
    console.log('\n⚠️ Extreme Compute Limit Breaches:');
    for (const msg of report.thresholdFailures) {
        console.log(`   - ${msg}`);
    }
    if (enforceGates) {
        process.exit(1);
    }
} else {
    console.log('\n✅ All extreme compute & cold-start simulation thresholds satisfied!');
}
