import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';

// Capture the environments at the actual spawn boundary without starting services.
const depths = {};
childProcess.spawn = (_command, args, options) => {
  depths[args.at(-1)] = options.env.CONFIRMATION_DEPTH;
  return new EventEmitter();
};
syncBuiltinESMExports();
await import('../../../runtime/worker-supervisor.mjs');
console.log(JSON.stringify(depths));
