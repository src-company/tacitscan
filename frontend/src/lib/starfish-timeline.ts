export const utcTime = (seconds: string | number) => {
  const date = new Date(Number(seconds) * 1000);
  return Number.isFinite(date.valueOf()) ? date.toISOString().slice(0, 19).replace("T", " ") : "—";
};

const symbols = ["ETH", "TAC", "DAI", "wstETH"];
function decimal(n: string, digits: number) {
  const padded = n.padStart(digits + 1, "0");
  return padded.slice(0, -digits) + ("." + padded.slice(-digits)).replace(/\.?0+$/, "");
}
const short = (v: string) => (v?.startsWith("0x") ? v.slice(0, 8) + "…" + v.slice(-6) : v);

export function describeEvent(name: string, a: Record<string, string>) {
  const asset = symbols[Number(a.assetId) - 1] ?? "units";
  switch (name) {
    case "CapsSet": {
      if (!/^0x[0-9a-f]{64}$/i.test(a.caps ?? "")) return "Asset limits changed";
      return symbols
        .map((symbol, i) => {
          const cap = BigInt("0x" + a.caps!.slice(2 + i * 16, 18 + i * 16));
          return symbol + " " + (cap === (1n << 64n) - 1n ? "uncapped" : decimal(String(cap), 8));
        })
        .join(" · ");
    }
    case "Skipped":
      return `Passed over ${a.count} starting at entry #${a.from}`;
    case "ForcedPaid":
      return `${decimal(a.amount!, 18)} ETH credited to ${short(a.to!)}`;
    case "ForcedRefunded":
      return `Entry #${a.index} · ${decimal(a.amount!, 18)} ETH credited to ${short(a.to!)}`;
    case "DropScheduled":
      return `Verifier #${a.index} · eligible from ${utcTime(a.when!)} UTC`;
    case "DropCancelled":
      return `Verifier #${a.index} retained`;
    case "VerifierDropped":
      return `Verifier #${a.index} · ${short(a.verifier!)}`;
    case "Joined":
    case "Left":
      return `${short(a.who!)} · seat #${a.seat} · epoch ${a.epoch}`;
    case "Claimed":
      return `${short(a.who!)} · ${decimal(a.amount!, 18)} TAC`;
    case "HouseRetired":
      return `Standing seats retired from epoch ${a.epoch}`;
    case "HouseChanged":
      return `${short(a.from!)} → ${short(a.to!)}`;
    case "HouseProposed":
      return /^0x0{40}$/.test(a.next ?? "") ? "Proposal cancelled" : "Next house " + short(a.next!);
    case "Endpoint":
      return `Announcement from ${short(a.who!)}`;
    case "Retired":
      return "Successor " + short(a.successor!);
    case "TacSwitched":
      return "New TAC token " + short(a.token!);
    case "Migrated":
      return `${decimal(a.value!, 8)} ${asset} to ${short(a.to!)}`;
    case "ExodusBegun":
      return "Emergency exits opened";
    case "Exited":
      return `Emergency exit · ${decimal(a.amount!, 18)} ${asset}`;
    case "BoxCompleted":
    case "BoxReclaimed":
      return "Box " + short(a.box!);
    case "Revoked":
      return "Intent " + short(a.digest!);
    case "Announced":
    case "Executed":
    case "Refunded":
      return "Escrow " + short(a.escrow!);
    default:
      return "—";
  }
}
