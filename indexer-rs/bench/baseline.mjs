import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createInterface } from 'node:readline';
import { decodePayload } from '../../indexer/dist/envelope.js';
import { jsonSafe } from '../../indexer/dist/protocol.js';
import { decodeTransaction } from '../../indexer/dist/observations.js';

function decoded(result) {
  if (!result.ok) return { error: result.reason };
  const e = result.envelope;
  const modern = 'modern' in e;
  const fields = jsonSafe(modern ? e.fields : e);
  let commitments = modern ? jsonSafe(e.commitments) : [];
  if (!modern && ['CXFER', 'T_CXFER_BPP', 'T_AXFER', 'T_AXFER_VAR', 'T_BURN'].includes(e.opcode)) {
    commitments = fields.outputs ?? [];
    if (e.opcode === 'T_AXFER_VAR') commitments = commitments.map((o, i) => ({...o, vout: i*2}));
  }
  return { opcode: e.opcode, fields, asset: e.assetId ?? null, commitments, modern };
}

const [mode, ...paths] = process.argv.slice(2);
if (mode === 'decode') {
  for await (const hex of createInterface({ input: process.stdin })) {
    console.log(JSON.stringify(decoded(decodePayload(new Uint8Array(Buffer.from(hex, 'hex'))))));
  }
} else if (mode === 'inspect') {
  for (const path of paths) {
    const block = JSON.parse(gunzipSync(fs.readFileSync(path)));
    for (const tx of block.txs) {
      for (const { inputIndex, result, rawScript } of decodeTransaction(tx)) {
        console.log(JSON.stringify({ txid: tx.txid, input: inputIndex, rawScript: Buffer.from(rawScript).toString('hex'),
          rawPayload: Buffer.from(result.rawPayload).toString('hex'), result: decoded(result) }));
      }
    }
  }
} else throw Error('expected decode or inspect');
