// Keep only the latest overview per deployment. Never replay another page's rows.
export function overviewReader<T>(timeoutMs = 8000) {
  const saved = new Map<"alpha" | "beta", T>();
  return async (network: "alpha" | "beta", firstPage: boolean, load: () => Promise<T | null>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const data = await Promise.race([
        load(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Starfish read timed out")), timeoutMs);
        }),
      ]);
      if (!data) saved.delete(network);
      else if (firstPage) saved.set(network, data);
      return { data, failed: false };
    } catch {
      return { data: firstPage ? saved.get(network) ?? null : null, failed: true };
    } finally {
      clearTimeout(timer);
    }
  };
}
