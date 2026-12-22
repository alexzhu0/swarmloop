#!/usr/bin/env node
import { runDeterministicSimulation } from "./simulator.ts";

function parseIntFlag(args: string[], flag: string, fallback: number): number {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1] !== undefined) {
    const val = Number.parseInt(args[idx + 1], 10);
    if (Number.isFinite(val)) return val;
  }
  const prefixed = args.find((a) => a.startsWith(`${flag}=`));
  if (prefixed) {
    const val = Number.parseInt(prefixed.slice(flag.length + 1), 10);
    if (Number.isFinite(val)) return val;
  }
  return fallback;
}

const argv = process.argv.slice(2);
const seed = parseIntFlag(argv, "--seed", 42);
const steps = parseIntFlag(argv, "--steps", 25_000);
const numSwarms = parseIntFlag(argv, "--swarms", 3);

const started = performance.now();
const stats = runDeterministicSimulation({ seed, steps, numSwarms });
const elapsedMs = Math.round(performance.now() - started);

console.log(
  JSON.stringify(
    {
      ok: true,
      elapsedMs,
      ...stats,
    },
    null,
    2,
  ),
);
