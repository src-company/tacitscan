export type Light = {
  slot: number;
  token: number;
  radius: number;
  born: number;
  strength: number;
};
// ETH, TAC, DAI, wstETH in protocol order.
const colors = ["#627eea", "#f7931a", "#f4b731", "#00a3ff"];
// Clockwise from upper left: ETH, TAC, wstETH, DAI.
const quadrants = [0, 1, 3, 2];
// Fluorescent counterparts in the same asset order as the arms.
const ringColors = ["#263aff", "#ff6500", "#ffdc00", "#00caff"];
const swallow = 4.2;
const bites = [0.91, 1.39, 1.72, 2.35, 2.73, 3.02, 3.82];
const black = "#070311",
  tau = Math.PI * 2;
type Point = { x: number; y: number };
const { sin, cos } = Math;
export function drawStar(
  g: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  t: number,
  lights: readonly Light[],
  activity = 3,
  burst = 0,
  shares: readonly number[] = [],
  tickers: readonly HTMLImageElement[] = [],
  exits: readonly { token: number; born: number }[] = [],
  motion = t,
) {
  const dot = (p: Point, size: number, fill: string) => {
    g.beginPath();
    g.arc(p.x, p.y, size, 0, tau);
    g.fillStyle = fill;
    g.fill();
  };
  const stroke = (color: string, width: number) => {
    g.strokeStyle = color;
    g.lineWidth = width;
    g.stroke();
  };
  const palette = (i: number) => colors[i % colors.length]!;
  const stretch = Math.min(1.16, Math.max(1, (x / r) * 0.67));
  g.save();
  g.translate(x, y);
  g.scale(r / 500, r / 500);
  g.lineJoin = "round";
  // Reserve 49% of reach for the mouth and visible arm. Square-root
  // scaling keeps small pools distinct. No quotes means equal lengths.
  const largest = Math.max(0, ...shares);

  const slots = new Map<Light, number>();
  const occupied = new Set<number>();
  for (const l of [...lights].reverse()) {
    const arm = quadrants.indexOf(l.token);
    let local = (l.slot * 13) % 30;
    // Share pads only once the limb is full.
    for (let n = 0; n < 30 && occupied.has(arm * 30 + local); n++)
      local = (local + 1) % 30;
    const index = arm * 30 + local;
    slots.set(l, index);
    occupied.add(index);
  }
  const pulse = (u: number) =>
    Math.abs(u) < 1 ? 0.5 + 0.5 * cos(Math.PI * u) : 0;
  const digestion = [-1, -1, -1, -1];
  let leanX = 0,
    leanY = 0,
    recoil = 0;
  for (const l of lights) {
    const age = t - l.born;
    if (age >= 0 && age < 0.72) {
      const angle = l.slot * 2.4 + (age / 0.74) * 0.86;
      const lean = 38 * pulse((age - 0.35) / 0.35);
      leanX += cos(angle) * lean;
      leanY += sin(angle) * lean;
    }
    const progress = (age - swallow) / 1.12;
    if (progress >= 0 && progress < 1) digestion[l.token] = progress;
  }
  const leanScale = Math.min(1, 38 / Math.max(1, Math.hypot(leanX, leanY)));
  for (const event of exits) {
    const age = t - event.born;
    recoil = Math.max(
      recoil,
      pulse((age - 0.84) / 0.31) - 0.2 * pulse((age - 1.22) / 0.25),
    );
  }
  const breath = sin(motion * 2);
  const expansion = 1 + 0.024 * breath - 0.075 * burst;
  g.scale(expansion, expansion);
  g.rotate(0.095 * sin(motion * 0.83) + 0.038 * sin(motion * 1.53));
  const sockets: Point[] = [];
  for (let arm = 0; arm < 4; arm++) {
    const token = quadrants[arm]!;
    const phase = arm * 2.37;
    const load = largest
      ? Math.sqrt(Math.max(0, shares[token] ?? 0) / largest)
      : 0.62;
    const ink = palette(token);
    const progress = digestion[token]!;
    const squeeze = progress < 0 ? 0 : Math.sin(Math.PI * progress);

    const axis = -Math.PI * 0.75 + (arm * tau) / 4 - 0.04;
    const sway = 0.085 * sin(0.87 * motion + phase);
    const reach =
      (0.49 + 0.51 * load) *
      (0.97 +
        0.023 * sin(motion * 1.3 + phase) -
        0.115 * recoil -
        0.03 * squeeze);
    // Integrate a changing curvature along each limb. Cable tracks, pads and
    // pigment all share the same moving cross sections.
    const spine: {
      x: number;
      y: number;
      nx: number;
      ny: number;
      width: number;
      blend: number;
    }[] = [];
    let px = 0,
      py = 0;
    const steps = 80;
    const root = 117 + 3 * breath;
    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      // Anchor the broad shoulders while the tips flex independently.
      const distance = i * 6.24 * reach;

      const beyond = Math.max(0, distance - root);
      const flex = Math.min(1, beyond / Math.min(95, reach * 135));
      const blend = flex * flex * (3 - 2 * flex);
      const a =
        axis +
        blend *
          (sway +
            (arm % 2 ? 1 : -1) * recoil * u * 0.48 +
            (0.38 + 0.35 * load) * u * sin(5.6 * u - 1.45 * motion + phase) +
            0.28 * u * sin(9 * u - 2.15 * motion + phase) +
            u ** 4 *
              ((0.74 + 0.82 * load) * sin(1.24 * motion - 4 * u + phase) +
                0.24));
      if (i) {
        px += cos(a) * 6.24 * reach;
        py += sin(a) * 6.24 * reach;
      }
      // A bulge under the traces followed by a narrower trailing contraction.
      const offset = u - (0.26 + 0.79 * progress);
      const muscle =
        squeeze *
        (0.43 * pulse(offset / 0.22) - 0.22 * pulse((offset + 0.19) / 0.17));
      const freeWidth =
        (1 + muscle + 0.09 * burst) *
        (121 * (1 - u) ** 1.36 + 35 * Math.sqrt(1 - u) + 6) *
        (0.76 + 0.45 * load) *
        (1 + 0.1 * sin(18 * u - 2 * motion + phase));
      // Keep a narrow notch at the rim, then taper toward the tip.
      const shoulder =
        0.825 * Math.min(distance, root) - 9 * (1 - Math.exp(-beyond / 32));
      const width = shoulder * (1 - blend) + freeWidth * blend;
      const normal = axis + (a - axis) * blend;
      spine.push({
        x: px,
        y: py,
        nx: -sin(normal),
        ny: cos(normal),
        blend,
        width,
      });
    }
    function at(i: number, k: number): Point {
      const p = spine[i]!,
        d = p.width * k;
      return { x: (p.x + p.nx * d) * stretch, y: p.y + p.ny * d };
    }
    function ribbon(k: number, fill: string, teeth = 0) {
      g.beginPath();
      for (const side of [-1, 1]) {
        for (let j = 0; j <= steps; j++) {
          const i = side < 0 ? j : steps - j;
          const p = at(i, side * (k + (i % 2 ? teeth * spine[i]!.blend : 0)));
          g.lineTo(p.x, p.y);
        }
      }
      g.closePath();
      g.fillStyle = fill;
      g.fill();
    }

    ribbon(1.16, ink, 0.1);
    ribbon(1.09, "#fff", 0.11);
    ribbon(1.03, ink, 0.12);
    ribbon(0.99, black);
    for (let j = 0; j < 6; j++)
      ribbon(0.94 - j * 0.062, j % 2 ? black : ink, 0.045);
    ribbon(0.57, black, 0.06);
    for (const side of [-1, 1]) {
      // Offset plated traces, branch pads and chequered scale edges.
      for (let lane = 1; lane <= 5; lane++) {
        g.beginPath();
        for (let i = 9; i < 80; i++) {
          const bend = i % 14 < 6 ? 0.042 : 0;
          const p = at(i, side * (lane * 0.093 + bend));
          g.lineTo(p.x, p.y);
        }
        stroke(lane === 3 ? "#fff" : ink, lane === 2 ? 3.8 : 1.9);
      }
      for (let i = 14; i < 76; i += 2) {
        g.beginPath();
        for (const [a, b] of [
          [i, 0.69],
          [i + 2, 0.71],
          [i + 1, 0.95],
          [i - 1, 0.92],
        ] as const) {
          const p = at(a, side * b);
          g.lineTo(p.x, p.y);
        }
        g.fillStyle = i % 4 === 0 ? black : ink;
        g.fill();
        const pad = at(i, 0.57 * side);
        dot(pad, 3.8, black);
        dot(pad, 2.35, ink);
      }
    }
    const base = Math.ceil(23 / reach);

    for (let i = 0; i < 10; i++)
      for (let j = -1; j <= 1; j++) {
        const p = at(Math.round(base + 4 + (i * (72 - base)) / 9), j * 0.61);
        sockets.push(p);
        dot(p, 7, black);
        dot(p, 4, ink);
        dot(p, 2, black);
      }
    for (
      let j = 0;
      j < Math.min(9, 1 + Math.ceil(Math.log2(1 + activity)));
      j++
    ) {
      const pos = (motion * (11 + j * 2) + 13 * j + 17 * arm) % 62;
      const i = 16 + Math.floor(pos),
        q = (j % 2 ? 1 : -1) * (0.11 + 0.1 * (j % 4));
      const p = at(i, q),
        next = at(i + 1, q);
      dot(
        {
          x: p.x + (next.x - p.x) * (pos % 1),
          y: p.y + (next.y - p.y) * (pos % 1),
        },
        3.4,
        "#fffef4",
      );
    }
  }
  // One jaw shared by the whole batch. The strongest contraction wins.
  let crush = 0,
    open = 0,
    feeding = 0,
    accent = palette(0);
  for (const l of lights) {
    const age = t - l.born;
    if (age < 0 || age >= swallow) continue;
    const weight = Math.min(1, age * 3, (swallow - age) * 3);
    const bite = Math.max(
      ...bites.map((beat, i) => {
        // Snap shut quickly, then release with a little resistance.
        const delta = age - beat - 0.046 * sin(l.slot + i * 3.7);
        return (
          pulse(delta / (delta < 0 ? 0.14 : i === 6 ? 0.32 : 0.24)) *
          (0.9 + 0.1 * cos(i * 2 + l.slot))
        );
      }),
    );
    if (bite > crush || !feeding) accent = palette(l.token);
    crush = Math.max(crush, bite);
    feeding = Math.max(feeding, weight);
    open = Math.max(open, pulse((age - 0.55) / 0.4));
  }
  // Two short contractions precede the outward throw.
  for (const event of exits) {
    const age = t - event.born;
    if (age < 0 || age > 1.45) continue;
    crush = Math.max(
      crush,
      0.54 * pulse((age - 0.15) / 0.15),
      pulse((age - 0.51) / 0.22),
    );
    open = Math.max(open, pulse((age - 0.84) / 0.31));
  }
  g.save();
  g.translate(leanX * leanScale, leanY * leanScale);
  g.translate(feeding * 9 * sin(t * 6.3), feeding * 5 * sin(t * 4));
  g.rotate(0.09 * feeding * sin(7 * t));
  g.scale(
    1 + 0.19 * crush + 0.12 * open,
    1 + 0.33 * open - 0.38 * crush + 0.08 * feeding,
  );
  // Serrated aperture with a matte black core.
  for (let ring = 0; ring <= 8; ring++) {
    g.beginPath();
    for (let i = 0; i < 100; i++) {
      const a =
        (i * tau) / 100 + 0.034 * sin(motion + ring * 0.38) + motion * 0.045;
      const radius =
        (148 - ring * 9.675 + (i % 2 ? 0 : 24 + 9 * sin(5 * a - motion * 2))) *
        (1 + 0.04 * sin(5 * a + motion) + 0.04 * breath - burst * 0.06);
      g.lineTo(cos(a) * radius, sin(a) * radius);
    }
    g.closePath();
    // Two full cycles of the arm colors, outside in.
    g.fillStyle = ring === 8 ? "#000" : ringColors[quadrants[ring % 4]!]!;
    g.fill();
  }
  // Draw the actual token under the incisors so the closing jaw occludes it.
  if (feeding)
    for (const l of lights) {
      const age = t - l.born;
      if (age < 0 || age >= swallow) continue;
      const u = Math.min(1, age / 0.74);
      const travel = 415 * (1 - u * u * (3 - 2 * u));
      const angle = l.slot * 2.4 + u * 0.86;
      const mass =
        Math.min(1, age * 6, (swallow - age) * 2.4) *
        (1 - (0.57 * Math.max(0, age - 0.9)) / (swallow - 0.9));
      const size = (32 + l.radius) * mass;
      const img = tickers[l.token];
      const color = palette(l.token);
      g.save();
      g.translate(
        travel * cos(angle) + u * 9 * sin(age * 6 + l.slot),
        travel * sin(angle) + u * 5 * sin(age * 9),
      );
      g.rotate(0.42 * (1 - u) + 0.2 * sin(age * 7 + l.slot));
      g.scale(1 + 0.29 * crush * u, 1 - 0.68 * crush * u);
      dot({ x: 0, y: 0 }, size + 3 * mass, color);
      if (img?.naturalWidth) g.drawImage(img, -size, -size, 2 * size, 2 * size);
      for (let k = 0; k < 7 && age > 0.84; k++) {
        const a = (k * tau) / 7 + age * 2;
        const d = size + (7 + 23 * crush) * mass;
        dot({ x: d * cos(a), y: d * sin(a) }, (2 + (k % 4)) * mass, color);
      }
      g.restore();
    }
  // Soft inner lips pull apart in strands. Offset teeth mesh on the downstroke.
  const gap = 47 + 5 * sin(3 * motion) + 10 * open - 43 * crush;
  for (const side of [-1, 1]) {
    g.save();
    g.scale(1, side);
    g.translate(side * 5 * sin(t * 8) * feeding, 0);
    for (let j = -8; j <= 8; j++) {
      const x = j * 7 + side * 1.7;
      const y =
        gap * Math.sqrt(1 - (x / 66) ** 2) +
        feeding * 5 * sin(j * 0.38 + t * 9 + side);
      const enamel = "#fff";
      const length =
        13 + 4 * sin(j * 7 + side) + 7 * feeding + (Math.abs(j) === 4 ? 9 : 0);
      g.beginPath();
      g.moveTo(x - 4, y + 3);
      g.quadraticCurveTo(x - 3, y - 5, x + side * 2, y - length);
      g.lineTo(x + 4, y + 4);
      g.fillStyle = enamel;
      g.fill();
      dot({ x, y: y + 2 }, 4.8, enamel);
      dot({ x: x - 1, y }, 1.6, "#fff");
    }
    g.restore();
  }
  if (feeding) {
    g.globalAlpha = 0.8 * feeding;
    for (const x of [-39, -23, 32]) {
      const h = gap * 0.8;
      g.beginPath();
      g.moveTo(x, -h);
      g.quadraticCurveTo(x + 11 * sin(t * 8 + x), h * 0.4, x, h);
      stroke(accent, 2 + 4 * crush);
      dot({ x: x + 5 * sin(t * 8 + x), y: h * 0.2 }, 3, accent);
    }
    g.globalAlpha = 1;
  }
  g.restore();
  function flare(p: Point, size: number, color: string, power: number) {
    const outer = size * (2 + power * 2);
    const halo = g.createRadialGradient(p.x, p.y, 0, p.x, p.y, outer);
    halo.addColorStop(0, "#fff");
    halo.addColorStop(0.34, color + "da");
    halo.addColorStop(1, color + "00");
    g.fillStyle = halo;
    g.fillRect(p.x - outer, p.y - outer, outer * 2, outer * 2);
    dot(p, size, color);
    dot(p, size * (0.24 + 0.48 * power), "white");
    if (power > 0.5) {
      g.beginPath();
      for (let i = 0; i < 8; i++) {
        const a = (i * tau) / 8;
        const d = size * (i % 2 ? 0.22 : 3.5) * (power - 0.5) * 2;
        g.lineTo(p.x + d * cos(a), p.y + d * sin(a));
      }
      g.fillStyle = "white";
      g.fill();
    }
  }
  for (const l of lights) {
    const age = t - l.born;
    if (age < 0) continue;
    const index = slots.get(l)!;
    const p = sockets[index]!;
    const color = colors[l.token]!;
    if (age < swallow) continue;
    // Illuminate the socket in place after the swallow.
    const fade = pulse(1 - Math.min(1, (age - swallow) / 0.8));
    const wave = pulse(
      sin(motion * 1.55 - (index % 30) * 0.085 + Math.floor(index / 30) * 2) *
        3,
    );
    const sparkle = pulse(
      sin(motion * (1.7 + (l.slot % 7) * 0.17) + l.slot * 7) * 4,
    );
    const power = fade * Math.min(1, 0.72 * wave + sparkle + burst * 0.55);
    const size = l.radius * (0.64 + power * 1.06) * (0.48 + 0.52 * l.strength);
    g.globalAlpha = fade;
    dot(p, size + 2, black);
    g.globalAlpha *= (0.46 + 0.54 * l.strength) * (0.55 + 0.45 * power);
    flare(p, size, color, power);
    g.globalAlpha = 1;
  }
  for (const { token, born } of exits) {
    const age = t - born;
    if (age < 0.64 || age > 1.84) continue;
    const u = (age - 0.64) / 1.2;
    const ink = palette(token);

    const img = tickers[token];
    const direction = token === 0 || token === 2 ? -1 : 1;
    // The ticker and trailing droplets follow the same falling arc.
    for (let k = 13; k >= 0; k--) {
      const q = u - 0.023 * k;
      if (q <= 0) continue;
      g.save();
      g.translate(
        direction * 395 * q,
        -730 * q + 1060 * q * q + sin(k * 5) * q * 35,
      );
      g.rotate(direction * q * 5);
      g.globalAlpha = Math.min(1, (1 - u) * 5);
      const size = (k ? 3 + (k % 5) : 39) * Math.min(1, q * 8);
      dot({ x: 0, y: 0 }, size, ink);
      if (!k && img?.naturalWidth)
        g.drawImage(img, -size, -size, 2 * size, 2 * size);
      g.restore();
    }
  }
  g.restore();
}
