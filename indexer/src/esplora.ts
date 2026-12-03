// Thin client over the Esplora REST API.
// Public free instances: mempool.space, blockstream.info.
// Same interface ports cleanly to a managed provider later — just swap
// the BitcoinDataSource impl.
import type { BitcoinDataSource, FullBlock } from "./source.js";

export interface EsploraTx {
  txid: string;
  version: number;
  locktime: number;
  size: number;
  weight: number;
  // null means "fee unknown" (e.g. RPC source doesn't include it without
  // an extra prevout fetch). Esplora always populates it.
  fee: number | null;
  vin: EsploraTxInput[];
  vout: EsploraTxOutput[];
  status: { confirmed: boolean; block_height?: number; block_hash?: string; block_time?: number };
}

export interface EsploraTxInput {
  txid: string;
  vout: number;
  prevout?: EsploraTxOutput | null;
  scriptsig: string;
  scriptsig_asm: string;
  witness?: string[];
  is_coinbase: boolean;
  sequence: number;
}

export interface EsploraTxOutput {
  scriptpubkey: string;
  scriptpubkey_asm: string;
  scriptpubkey_type: string;
  scriptpubkey_address?: string;
  value: number;
}

export interface EsploraBlock {
  id: string;
  height: number;
  version: number;
  timestamp: number;
  tx_count: number;
  size: number;
  weight: number;
  merkle_root: string;
  previousblockhash: string | null;
  nonce: number;
  bits: number;
  difficulty: number;
}

export class EsploraClient implements BitcoinDataSource {
  readonly name: string;
  private partialBlock?: { hash: string; txCount: number; pages: EsploraTx[][] };
  private readonly cooldowns = new Map<string, number>();
  constructor(
    private readonly primary: string,
    private readonly fallback?: string,
    // Optional auth headers, e.g. {"api-key": "..."} for Maestro. Merged
    // into every request. We don't bake provider-specific knowledge in;
    // the caller in indexer.ts decides what to send.
    private readonly authHeaders?: Record<string, string>,
    nameOverride?: string,
  ) {
    this.name = nameOverride ?? "esplora";
  }

  async fetchBlock(height: number): Promise<FullBlock> {
    const hash = await this.getBlockHashByHeight(height);
    const block = await this.getBlock(hash);
    if (block.id !== hash || block.height !== height || !Number.isSafeInteger(block.tx_count) || block.tx_count < 1) {
      throw new Error(`Invalid Esplora block metadata for height ${height}`);
    }
    const txs = await this.getAllBlockTxs(hash, block.tx_count);
    return {
      hash: block.id,
      height: block.height,
      timestamp: block.timestamp,
      previousblockhash: block.previousblockhash,
      tx_count: block.tx_count,
      txs,
    };
  }

  private endpoints(): string[] {
    return this.fallback ? [this.primary, this.fallback] : [this.primary];
  }

  private fetchJson<T>(path: string): Promise<T> {
    return this.request(path, (r) => r.json() as Promise<T>);
  }

  private fetchText(path: string): Promise<string> {
    return this.request(path, (r) => r.text());
  }

  // Retry a transient network failure once. A throttled host stays out of
  // rotation across requests; the caller can immediately use its next source.
  private async request<T>(path: string, parse: (r: Response) => Promise<T>): Promise<T> {
    let lastError: unknown = new Error(`All ${this.name} endpoints are cooling down`);
    for (let attempt = 0; attempt < 2; attempt++) {
      let transient = false;
      for (const base of this.endpoints()) {
        if ((this.cooldowns.get(base) ?? 0) > Date.now()) continue;
        try {
          const response = await fetch(base + path, {
            headers: { "user-agent": "tacitscan-indexer/0.1", ...this.authHeaders },
            signal: AbortSignal.timeout(15_000),
          });
          if (response.ok) return await parse(response);
          lastError = new Error(`HTTP ${response.status} from ${this.name} on ${path}`);
          if (response.status === 429) {
            const delay = parseRetryAfter(response.headers.get("retry-after")) || 15_000;
            this.cooldowns.set(base, Date.now() + delay);
          } else if (response.status >= 500) {
            transient = true;
          }
          await response.body?.cancel();
        } catch (error) {
          lastError = error;
          transient = true;
        }
      }
      if (!transient) break;
      if (attempt === 0) await sleep(500);
    }
    throw lastError;
  }

  async getTipHeight(): Promise<number> {
    const t = await this.fetchText(`/blocks/tip/height`);
    return Number(t.trim());
  }

  async getBlockHashByHeight(height: number): Promise<string> {
    return (await this.fetchText(`/block-height/${height}`)).trim();
  }

  async getBlock(hash: string): Promise<EsploraBlock> {
    return this.fetchJson<EsploraBlock>(`/block/${hash}`);
  }

  // Esplora returns block transactions in pages of 25, ordered by tx_index.
  async getBlockTxs(hash: string, startIndex: number): Promise<EsploraTx[]> {
    return this.fetchJson<EsploraTx[]>(`/block/${hash}/txs/${startIndex}`);
  }

  async getMempoolTxids(): Promise<string[]> {
    return this.fetchJson<string[]>(`/mempool/txids`);
  }

  async fetchTx(txid: string): Promise<EsploraTx> {
    return this.fetchJson<EsploraTx>(`/tx/${txid}`);
  }

  // Fetch all tx pages of a block in parallel. Esplora pages are 25 txs
  // each — a 3000-tx mainnet block is 120 page calls. Sequential at ~50ms
  // each = 6s per block; parallel-bounded at concurrency 8 ≈ 750ms.
  async getAllBlockTxs(hash: string, txCount: number, concurrency = 8): Promise<EsploraTx[]> {
    const offsets: number[] = [];
    for (let i = 0; i < txCount; i += 25) offsets.push(i);
    // A public provider may throttle halfway through a large block. Retain only
    // that block's completed pages so the next walk resumes at missing offsets.
    if (this.partialBlock?.hash !== hash || this.partialBlock.txCount !== txCount) {
      this.partialBlock = { hash, txCount, pages: new Array(offsets.length) };
    }
    const partial = this.partialBlock;
    const results = partial.pages;
    let next = 0;
    let stopped = false;
    const workers = Array.from({ length: Math.min(concurrency, offsets.length) }, async () => {
      while (!stopped) {
        const idx = next++;
        if (idx >= offsets.length) return;
        if (results[idx]) continue;
        try {
          const offset = offsets[idx]!;
          const page = await this.getBlockTxs(hash, offset);
          if (!Array.isArray(page) || page.length !== Math.min(25, txCount - offset)) throw new Error(`Incomplete transaction page at ${offset}`);
          results[idx] = page;
        } catch (error) {
          stopped = true;
          throw error;
        }
      }
    });
    for (const result of await Promise.allSettled(workers)) {
      if (result.status === "rejected") throw result.reason;
    }
    if (this.partialBlock === partial) this.partialBlock = undefined;
    const out: EsploraTx[] = [];
    for (const page of results) if (page) out.push(...page);
    return out;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

function parseRetryAfter(header: string | null): number {
  if (!header) return 0;
  if (/^\d+$/.test(header.trim())) return Number(header) * 1000;
  return Math.max(0, Date.parse(header) - Date.now()) || 0;
}
