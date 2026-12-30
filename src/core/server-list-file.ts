/**
 * Minecraft's `servers.dat`: the multiplayer list, one uncompressed NBT compound `{ servers: [{ name, ip, … }] }`.
 * Only the entry that belongs to a SeedHost world is added or changed. Every other entry, and every field this code
 * doesn't know, is written back exactly as it was read; a file that can't be read in full is left alone.
 */
type Tag = { type: number; value: unknown };
type Compound = Map<string, Tag>;
type List = { of: number; items: unknown[] };
const MAX_BYTES = 8 * 1024 * 1024, MAX_DEPTH = 64, MAX_ITEMS = 100000;

class Reader {
  at = 0;
  constructor(private readonly bytes: Buffer) {}
  private take(size: number): Buffer {
    if (size < 0 || this.at + size > this.bytes.length) throw new Error('The server list is cut short');
    const part = this.bytes.subarray(this.at, this.at + size);
    this.at += size;
    return part;
  }
  byte(): number { return this.take(1).readUInt8(); }
  text(): string { return this.take(this.take(2).readUInt16BE()).toString('latin1'); } // kept byte for byte, see encode()
  value(type: number, depth = 0): unknown {
    if (depth > MAX_DEPTH) throw new Error('The server list is nested too deeply');
    switch (type) {
      case 1: return Buffer.from(this.take(1));
      case 2: return Buffer.from(this.take(2));
      case 3: case 5: return Buffer.from(this.take(4));
      case 4: case 6: return Buffer.from(this.take(8));
      case 7: case 11: case 12: { const count = this.take(4), size = count.readInt32BE() * (type === 7 ? 1 : type === 11 ? 4 : 8); return Buffer.concat([count, this.take(size)]); }
      case 8: return this.text();
      case 9: {
        const of = this.byte(), count = this.take(4).readInt32BE(), items: unknown[] = [];
        if (count < 0 || count > MAX_ITEMS || of > 12 || (count > 0 && of === 0)) throw new Error('The server list is damaged');
        for (let i = 0; i < count; i++) items.push(this.value(of, depth + 1));
        return { of, items } satisfies List;
      }
      case 10: {
        const out: Compound = new Map();
        for (let inner = this.byte(); inner !== 0; inner = this.byte()) { const name = this.text(); if (out.has(name)) throw new Error('Duplicate server list field'); out.set(name, { type: inner, value: this.value(inner, depth + 1) }); }
        return out;
      }
      default: throw new Error('The server list is damaged');
    }
  }
}

const textBytes = (raw: string) => { const bytes = Buffer.from(raw, 'latin1'), size = Buffer.alloc(2); size.writeUInt16BE(bytes.length); return Buffer.concat([size, bytes]); };
function encodeValue(type: number, value: unknown): Buffer {
  if (type === 8) return textBytes(value as string);
  if (type === 9) { const { of, items } = value as List, head = Buffer.alloc(5); head.writeUInt8(of); head.writeInt32BE(items.length, 1); return Buffer.concat([head, ...items.map((item) => encodeValue(of, item))]); }
  if (type === 10) return Buffer.concat([...[...(value as Compound)].flatMap(([name, tag]) => [Buffer.from([tag.type]), textBytes(name), encodeValue(tag.type, tag.value)]), Buffer.from([0])]);
  return value as Buffer;
}
/** Names and addresses are plain UTF-8 here; Java's own encoding only differs for emoji and NUL, which are left out. */
const encode = (text: string) => Buffer.from(text.replace(/[\u0000\u{10000}-\u{10FFFF}]/gu, ''), 'utf8').toString('latin1');
const decode = (raw: unknown) => typeof raw === 'string' ? Buffer.from(raw, 'latin1').toString('utf8') : '';

function parse(bytes: Buffer): Compound {
  if (bytes.length > MAX_BYTES) throw new Error('The server list is too large');
  const reader = new Reader(bytes);
  if (reader.byte() !== 10) throw new Error('The server list is not in Minecraft’s format');
  if (reader.text() !== '') throw new Error('Unexpected server list root');
  const root = reader.value(10) as Compound;
  if (reader.at !== bytes.length) throw new Error('Unexpected data after the server list');
  const servers = root.get('servers');
  if (servers && (servers.type !== 9 || ((servers.value as List).items.length && (servers.value as List).of !== 10))) throw new Error('The server list is damaged');
  return root;
}

/** The entries of a servers.dat. Throws when it can't be read. */
export function readServerList(bytes: Buffer): Array<{ name: string; ip: string }> {
  return ((parse(bytes).get('servers')?.value as List | undefined)?.items ?? []).map((entry) => ({ name: decode((entry as Compound).get('name')?.value), ip: decode((entry as Compound).get('ip')?.value) }));
}

/**
 * The same list with this world in it: its earlier entry gets the new address (and name, unless the player renamed it),
 * or a new entry goes first. Returns null when nothing has to change.
 */
export function withServer(bytes: Buffer | null, world: { name: string; address: string; oldName?: string | null; oldAddress?: string | null }): Buffer | null {
  const root: Compound = bytes ? parse(bytes) : new Map();
  const list = (root.get('servers')?.value as List | undefined) ?? { of: 10, items: [] };
  const entries = list.items as Compound[], ip = (entry: Compound) => decode(entry.get('ip')?.value).toLowerCase();
  const current = entries.find((entry) => ip(entry) === world.address.toLowerCase());
  // A destination already listed independently is the player's, not a link we can rename or claim.
  if (current && world.oldAddress?.toLowerCase() !== world.address.toLowerCase()) return null;
  const old = world.oldAddress ? entries.filter(entry => ip(entry) === world.oldAddress!.toLowerCase()) : [];
  const matches = old.length > 1 ? old.filter(entry => world.oldName && entry.get('name')?.value === encode(world.oldName)) : old;
  if (old.length > 1 && matches.length !== 1) throw new Error('More than one server uses the old address. Check the duplicate entries in Minecraft.');
  const entry = matches[0];
  if (entry) {
    const rename = Boolean(world.oldName) && world.oldName !== world.name && decode(entry.get('name')?.value) === world.oldName;
    if (current && !rename) return null;
    entry.set('ip', { type: 8, value: encode(world.address) });
    if (rename) entry.set('name', { type: 8, value: encode(world.name) });
  } else entries.unshift(new Map<string, Tag>([['name', { type: 8, value: encode(world.name) }], ['ip', { type: 8, value: encode(world.address) }]]));
  // A successful write must not produce a list that the next sync cannot read.
  if (entries.length > MAX_ITEMS) throw new Error('The server list is too large');
  root.set('servers', { type: 9, value: { of: 10, items: entries } satisfies List });
  const result = Buffer.concat([Buffer.from([10, 0, 0]), encodeValue(10, root)]);
  if (result.length > MAX_BYTES) throw new Error('The server list is too large');
  return result;
}

/** Drop only the unique entry delivered to this instance. Preserve player edits and all unknown NBT. */
export function withoutServer(bytes: Buffer, name: string, address: string): Buffer | null {
  const root = parse(bytes), list = root.get('servers')?.value as List | undefined;
  if (!list) return null;
  const matches = (list.items as Compound[]).filter(entry => entry.get('name')?.value === encode(name)
    && decode(entry.get('ip')?.value).toLowerCase() === address.toLowerCase());
  if (matches.length !== 1) return null;
  list.items.splice(list.items.indexOf(matches[0]!), 1);
  return Buffer.concat([Buffer.from([10, 0, 0]), encodeValue(10, root)]);
}
