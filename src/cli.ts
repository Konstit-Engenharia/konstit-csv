#!/usr/bin/env bun

import { runCli } from './cli-schema.js';

process.exitCode = await runCli(Bun.argv.slice(2));
