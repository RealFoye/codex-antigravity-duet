#!/usr/bin/env node
// node:sqlite prints an ExperimentalWarning on Node 22; it is noise for an MCP server.
const emit = process.emitWarning;
process.emitWarning = (w, ...rest) => {
  if (String(w?.message ?? w).includes('SQLite')) return;
  return emit.call(process, w, ...rest);
};

const { main } = await import('../src/cli.js');
try {
  await main(process.argv.slice(2));
} catch (e) {
  console.error(e.message || e);
  process.exit(1);
}
