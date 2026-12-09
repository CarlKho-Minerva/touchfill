// TEST ONLY. A password manager held in memory, so tests can plant canary secrets.

export class MemoryAdapter {
  constructor({ name = "mem", items = [] } = {}) {
    this.name = name;
    this.items = items;
    this.reads = [];
  }

  async status() {
    return { ok: true, detail: `${this.items.length} items` };
  }

  async search() {
    return this.items.map(({ id, title, username, urls, totp }) => ({ id, title, username, urls, hasTotp: !!totp }));
  }

  async getSecret(id, { reason } = {}) {
    this.reads.push({ id, reason });
    const it = this.items.find((i) => i.id === id);
    if (!it) throw new Error(`no item ${id}`);
    if (it.throwWith) throw new Error(it.throwWith);
    return { username: it.username, password: it.password, totp: it.totp || "" };
  }
}
