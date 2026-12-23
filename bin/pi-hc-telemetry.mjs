#!/usr/bin/env node
/**
 * Local pi-hc telemetry CLI: summarize OTLP/JSONL tool spans stored under
 * `<agentDir>/pi-hc/telemetry/`. Local only; no network upload.
 */
import { runTelemetryCli } from '../src/telemetry-cli.ts';

process.exitCode = runTelemetryCli(process.argv.slice(2));
