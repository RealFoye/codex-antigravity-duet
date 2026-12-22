#!/usr/bin/env node
// Trap executable for zero-misinvocation tests: if ever executed, increments/logs to
// DUET_TRAP_LOG (or sibling .trap.log) and exits non-zero.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const logFile = process.env.DUET_TRAP_LOG || `${self}.log`;
fs.mkdirSync(path.dirname(logFile), { recursive: true });
fs.appendFileSync(logFile, JSON.stringify({ bin: self, args: process.argv.slice(2), at: Date.now() }) + '\n');
process.stderr.write(`TRAP EXECUTED: ${self} ${process.argv.slice(2).join(' ')}\n`);
process.exit(99);
