// Recheck the deployed SP1 v6.1.0 Praxis proof locally without eth_call.
// Program and key identifiers match contracts/starfish/programs/pins.json
// and src/sp1-praxis/SP1VerifierPraxis.sol in z0r0z/tacit a956fa4ee.
import { bn254 } from "@noble/curves/bn254";
import { sha256 } from "viem";
import * as vk from "./starfish-verification-key.js";

const PROGRAM_VKEY = 0x003051534433e158c5c285d671a3584e2eeed9a1cc2479b0dcbb7eab4bd4dceen;
const VK_ROOT = 0x002f850ee998974d6cc00e50cd0814b098c05bfade466d28573240d057f25352n;
const { Fp, Fp12 } = bn254.fields;
const g1 = ([x, y]) => bn254.G1.ProjectivePoint.fromAffine({ x, y });
const g2 = ([x1, x0, y1, y0]) =>
  bn254.G2.ProjectivePoint.fromAffine({ x: { c0: x0, c1: x1 }, y: { c0: y0, c1: y1 } });
const inputs = [vk.PUB_0, vk.PUB_1, vk.PUB_2, vk.PUB_3, vk.PUB_4].map(g1);
const constant = g1(vk.CONSTANT);
const alpha = g1(vk.ALPHA);
const [beta, gamma, delta] = [vk.BETA_NEG, vk.GAMMA_NEG, vk.DELTA_NEG].map(g2);

export function verifySp1(publicValues, proof) {
  if (!/^0x[0-9a-f]{1152}$/i.test(publicValues) || !/^0x37a97008[0-9a-f]{704}$/i.test(proof)) return false;
  const [exit, root, nonce, ...coords] = proof
    .slice(10)
    .match(/.{64}/g)
    .map((x) => BigInt("0x" + x));
  if (exit !== 0n || root !== VK_ROOT || nonce >= bn254.fields.Fr.ORDER || coords.some((x) => x >= Fp.ORDER))
    return false;
  const digest = BigInt(sha256(publicValues)) & ((1n << 253n) - 1n);
  const scalars = [PROGRAM_VKEY, digest, exit, root, nonce];
  const linear = inputs.reduce(
    (sum, p, i) => (scalars[i] === 0n ? sum : sum.add(p.multiplyUnsafe(scalars[i]))),
    constant,
  );
  try {
    // pairingBatch checks point validity and subgroup membership.
    const product = bn254.pairingBatch([
      { g1: g1(coords), g2: g2(coords.slice(2)) },
      { g1: g1(coords.slice(6)), g2: delta },
      { g1: alpha, g2: beta },
      { g1: linear, g2: gamma },
    ]);
    return Fp12.eql(product, Fp12.ONE);
  } catch {
    return false;
  }
}
