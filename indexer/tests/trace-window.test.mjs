import assert from 'node:assert/strict';
import test from 'node:test';
import { readBlockCallTraces } from '../src/settlements.ts';

test('historical trace windows link every header, validate every transaction and reach the pinned end', async () => {
  const headers = [
    { parentHash:'start', hash:'first', transactions:['tx1'] },
    { parentHash:'first', hash:'last', transactions:['tx2'] },
  ];
  const traces = [
    [{ txHash:'tx1', result:{ type:'CALL', to:'pool' } }],
    [{ txHash:'tx2', result:{ type:'CALL', to:'elsewhere' } }],
  ];
  const calls = [];
  const rpc = async (method, [tag]) => {
    calls.push(method);
    return (method === 'eth_getBlockByNumber' ? headers : traces)[Number(BigInt(tag)) - 100];
  };
  const run = () => readBlockCallTraces(rpc,100,101,'pool',undefined,[],'start','last');
  assert.deepEqual([...(await run()).keys()], ['tx1']);
  assert.deepEqual(calls, ['eth_getBlockByNumber','debug_traceBlockByNumber','eth_getBlockByNumber','debug_traceBlockByNumber']);
  headers[1].parentHash = 'fork';
  await assert.rejects(run(), /Block changed/);
  headers[1].parentHash = 'first';
  headers[1].hash = 'new end';
  await assert.rejects(run(), /Block changed/);
  headers[1].hash = 'last';
  traces[0][0].txHash = 'wrong';
  await assert.rejects(run(), /Invalid block trace/);
  traces[0] = [];
  await assert.rejects(run(), /Incomplete block trace/);
});
