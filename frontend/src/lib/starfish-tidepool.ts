import { printPass } from "./starfish-print";

import { drawStar, type Light } from "./starfish-skin";

import type { Bulb } from "./starfish-bulbs";

export function mount(pool: HTMLElement) {
  const target = pool.querySelector("canvas")!;
  const layer = document.createElement("canvas");
  let print = printPass(target);
  function fallback() {
    print = null;
    target.replaceWith(layer);
    draw();
  }
  const ctx = layer.getContext("2d")!;
  const tickers = ["eth", "tac", "dai", "wsteth"].map((name) => {
    const image = new Image();
    image.onload = () => {
      if (visible) draw();
    };
    image.src = "/brand/tk-" + name + ".svg";
    return image;
  });
  let shares: number[] = [];
  let initialized = false;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let t = 0,
    last = 0,
    visible = false,
    frame = 0;
  let totals: string[] | undefined;
  let exits: { token: number; born: number }[] = [];
  let lights: Light[] = [];
  let height = 0,
    activity = 0,
    motion = 0,
    speed = 0.35,
    beats = 0,
    arrival = -10,
    verified = false;
  function update() {
    const state = document.getElementById("tracker")?.dataset;
    if (state?.shares) shares = JSON.parse(state.shares);
    const next = Number(state?.landing);
    if (next > 0) {
      if (height && next > height && !reduced.matches) {
        arrival = t;
        // Bound catch-up after an indexing outage.
        beats = Math.min(6, next - height);
      }
      if (state?.outflows && next >= height) {
        const current: string[] = JSON.parse(state.outflows);
        if (totals && next > height && !reduced.matches) {
          const previous = totals;
          exits = current
            .flatMap((amount, token) =>
              BigInt(amount) > BigInt(previous[token] ?? amount) ? [token] : [],
            )
            .map((token, i) => ({ token, born: t + i * 1.45 }));
        }
        totals = current;
      }
      height = next;
      activity = Number(state?.activity) || 0;
      verified = state?.verified === "yes";
    }
    const data = document.getElementById("tracker")?.dataset.bulbs;
    if (!data) {
      if (visible && reduced.matches) draw();
      return;
    }
    const incoming = JSON.parse(data) as Bulb[];
    // Newest first. Ignore brightness changes when finding the prior head.
    const head = lights[0];
    const offset = incoming.findIndex(
      ([slot, token, radius]) =>
        slot === head?.slot && token === head.token && radius === head.radius,
    );
    const count =
      !initialized || reduced.matches
        ? 0
        : offset < 0
          ? incoming.length
          : offset;
    const spacing = Math.min(4.3, 7 / Math.max(1, count - 1));
    lights = incoming.map(([slot, token, radius, strength], i) => ({
      slot,
      token,
      radius,
      strength: strength / 8,
      born:
        i < count
          ? t + (count - i - 1) * spacing
          : (lights[i - count]?.born ?? -10),
    }));
    initialized = true;
    if (visible && reduced.matches) draw();
  }
  function draw() {
    const w = layer.width,
      h = layer.height;
    if (!w || !h) return;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, w, h);
    const elapsed = t - arrival;
    const burst =
      elapsed >= 0 && elapsed < beats && !reduced.matches
        ? Math.sin(Math.PI * (elapsed % 1)) ** 4
        : 0;
    drawStar(
      ctx,
      w * 0.5,
      h * 0.505,
      Math.min(w * 0.441, h * 0.45),
      t,
      lights,
      activity,
      burst,
      shares,
      tickers,
      exits,
      motion,
    );
    print?.(layer, motion, burst, verified ? Math.sin(Math.PI * burst) : 0);
  }
  function animate(now: number) {
    if (now - last >= 1000 / 24) {
      const dt = Math.min(0.08, (now - last) / 1000);
      t += dt;
      // Keep event durations in real seconds while ambient motion eases to its new tempo.
      const targetSpeed = 0.28 + (1.24 * activity) / (activity + 5);
      speed += (targetSpeed - speed) * (1 - Math.exp(-dt / 1.6));
      motion += dt * speed;
      last = now;
      draw();
    }
    frame = requestAnimationFrame(animate);
  }
  function resume() {
    cancelAnimationFrame(frame);
    if (reduced.matches) exits = [];
    if (reduced.matches) for (const light of lights) light.born = -10;
    if (!visible || document.hidden) return;
    draw();
    if (!reduced.matches) frame = requestAnimationFrame(animate);
  }
  function resize() {
    const scale = Math.min(
      devicePixelRatio,
      1.75,
      1600 / Math.max(1, pool.clientWidth),
    );
    target.width = layer.width = Math.round(pool.clientWidth * scale);
    target.height = layer.height = Math.round(pool.clientHeight * scale);

    resume();
  }
  if (!print) fallback();
  else target.addEventListener("webglcontextlost", fallback, { once: true });
  update();
  resize();
  new ResizeObserver(resize).observe(pool);
  new IntersectionObserver(([entry]) => {
    visible = !!entry?.isIntersecting;
    resume();
  }).observe(pool);
  document.addEventListener("visibilitychange", resume);
  document.addEventListener("starfish:updated", update);
  reduced.addEventListener("change", resume);
}
