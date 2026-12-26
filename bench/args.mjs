// Tiny option parser for the benchmark scripts: repeated flags become lists.
export function commandArgs(argv) {
  const values = new Map();
  for (let at = 0; at < argv.length; at += 1) {
    const key = argv[at] ?? "";
    if (!key.startsWith("--")) continue;
    const name = key.slice(2);
    const value = argv[at + 1] ?? "";
    at += 1;
    const list = values.get(name) ?? [];
    list.push(value);
    values.set(name, list);
  }
  return {
    get: (name) => values.get(name)?.at(-1),
    getAll: (name) => values.get(name) ?? [],
  };
}
