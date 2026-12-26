// Both observations contain only JSON values. Array position is significant.
type Difference = { path: string; cold?: unknown; worker?: unknown };

export function differences(cold: unknown, worker: unknown): Difference[] {
  const result: Difference[] = [];
  function compare(path: string, a: unknown, b: unknown) {
    if (a === b) return;
    if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const key of [...keys].sort()) {
        const next = path + "/" + key.replaceAll("~", "~0").replaceAll("/", "~1");
        const left = (a as Record<string, unknown>)[key], right = (b as Record<string, unknown>)[key];
        if (!Object.hasOwn(a, key)) result.push({ path: next, worker: right });
        else if (!Object.hasOwn(b, key)) result.push({ path: next, cold: left });
        else compare(next, left, right);
      }
    } else result.push({ path, cold: a, worker: b });
  }
  compare("", cold, worker);
  return result;
}
