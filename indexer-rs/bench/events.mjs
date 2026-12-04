import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import abis from '../../indexer/src/vendor/evm-events.json' with { type: 'json' };
import { decodeEvmLog } from '../../indexer/dist/evm.js';
const require = createRequire(new URL('../../indexer/package.json', import.meta.url));
const { encodeAbiParameters, encodeEventTopics } = require('viem');
function sample(p) {
  if (p.type.endsWith('[]')) return [sample({...p,type:p.type.slice(0,-2)})];
  if (p.type === 'tuple') return Object.fromEntries(p.components.map(c=>[c.name,sample(c)]));
  if (p.type === 'address') return '0x'+'ab'.repeat(20);
  if (p.type === 'bytes') return '0x010203';
  if (/^bytes\d+$/.test(p.type)) return '0x'+'ab'.repeat(Number(p.type.slice(5)));
  if (p.type.startsWith('uint')) return BigInt(p.type.slice(4))>=64n ? 2n**56n+1n : 7;
  if (p.type.startsWith('int')) return -9n;
  if (p.type === 'bool') return true;
  if (p.type === 'string') return 'bridge asset';
  throw Error('unhandled ABI test type '+p.type);
}
if (process.argv[2] === 'fixtures') {
  for (const [contract,events] of Object.entries(abis)) {
    for (const e of events) {
      const indexed=e.inputs.filter(p=>p.indexed), plain=e.inputs.filter(p=>!p.indexed);
      const args=Object.fromEntries(indexed.map(p=>[p.name,sample(p)]));
      const topics=encodeEventTopics({abi:[e],eventName:e.name,args});
      const data=encodeAbiParameters(plain,plain.map(sample));
      console.log(JSON.stringify({contract, name:e.name,log:{topics,data}}));
    }
  }
} else {
  for await (const line of createInterface({input:process.stdin})) {
    const {contract,log}=JSON.parse(line);
    console.log(JSON.stringify(decodeEvmLog(log,contract)));
  }
}
