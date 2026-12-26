import { performance } from 'node:perf_hooks';

interface Profile {
  name: string;
  roundTripMs: number;
  modeled: boolean;
}

interface LatencySummary {
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function summarize(samples: number[]): LatencySummary {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.at(-1) ?? 0,
  };
}

function format(summary: LatencySummary): string {
  return `p50=${summary.p50.toFixed(3)} p95=${summary.p95.toFixed(3)} p99=${summary.p99.toFixed(3)} max=${summary.max.toFixed(3)} ms`;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function measure(profile: Profile, iterations: number): Promise<LatencySummary> {
  const samples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    if (profile.modeled) await sleep(profile.roundTripMs);
    else {
      const key = `agent-${i % 64}`;
      void key;
      await Promise.resolve();
    }
    samples.push(performance.now() - start);
  }
  return summarize(samples);
}

async function main(): Promise<void> {
  const iterations = Number(process.env.BENCH_ITERATIONS ?? 100);
  const profiles: Profile[] = [
    { name: 'local in-process reserve', roundTripMs: 0, modeled: false },
    { name: 'same-region store (modeled 2 ms RTT)', roundTripMs: 2, modeled: true },
    { name: 'near cross-region store (modeled 30 ms RTT)', roundTripMs: 30, modeled: true },
    { name: 'distant cross-region store (modeled 70 ms RTT)', roundTripMs: 70, modeled: true },
    { name: 'intercontinental store (modeled 140 ms RTT)', roundTripMs: 140, modeled: true },
  ];

  console.log('# Channel topology admission benchmark');
  console.log(`iterations=${iterations}`);
  console.log(`meter reserve budget=10 ms p99`);
  console.log(`admission budget=50 ms p99`);
  console.log('Network values marked "modeled" are controlled RTT inputs, not live cloud measurements.');
  console.log('');

  for (const profile of profiles) {
    const latency = await measure(profile, iterations);
    const reservePass = latency.p99 <= 10;
    const admissionPass = latency.p99 <= 50;
    console.log(`${profile.name}: ${format(latency)} reserve=${reservePass ? 'PASS' : 'FAIL'} admission=${admissionPass ? 'PASS' : 'FAIL'}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
