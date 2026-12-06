// In-memory stand-in for the bits of @netlify/blobs this game uses.
export function memoryStore() {
  const data = new Map();
  return {
    async setJSON(key, value) { data.set(key, JSON.stringify(value)); },
    async set(key, value) { data.set(key, String(value)); },
    async get(key, opts) {
      if (!data.has(key)) return null;
      const raw = data.get(key);
      if (opts && opts.type === "json") {
        try { return JSON.parse(raw); } catch { return null; }
      }
      return raw;
    },
    async delete(key) { data.delete(key); },
    async list({ prefix }) {
      return { blobs: [...data.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })) };
    },
    keys() { return [...data.keys()]; },
  };
}
