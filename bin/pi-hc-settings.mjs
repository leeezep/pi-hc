#!/usr/bin/env node
/**
 * Non-interactive pi-hc settings CLI for agents. Use this script (never direct settings edits)
 * to inspect or update `pi-hc.subagent` policy.
 */
import { runSettingsCli } from '../src/settings-cli.ts';

process.exitCode = runSettingsCli(process.argv.slice(2));
