#!/usr/bin/env node
'use strict';

const { runCli } = require('./labCliRuntime');

async function main() {
  const result = await runCli(process.argv.slice(2));
  process.stdout.write(`${result.output}\n`);
  process.exitCode = result.exitCode;
}

if (require.main === module) {
  main().catch(error => {
    process.stdout.write(`${JSON.stringify({
      contract: 'TradingLabCliError',
      version: 1,
      ok: false,
      error: {
        code: error.apiCode || 'CLI_OPERATION_FAILED',
        message: error.message || 'Trading Lab command failed'
      }
    })}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main };
