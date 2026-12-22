#!/usr/bin/env node
import { runCli } from "../cli/main.ts";

runCli(process.argv.slice(2)).catch((err) => {
  console.error(`swarmloop error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
