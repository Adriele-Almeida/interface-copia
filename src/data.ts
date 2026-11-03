import raw from "./catalog.json";

export type Format = "post" | "story";
export type Product = { id: string; name: string; captions: string[] };
export type Piece = { id: string; product: string; format: Format; image: string; w: number; h: number };
/** custom: legendas editadas, por número da legenda ("0", "1"...). Coluna custom_captions no Supabase. */
export type Slot = { at: string | null; caption: number; programmed: boolean; custom?: Record<string, string> | null };
export type GradeMap = Record<string, Slot>;
export type Status = "programado" | "sem";

type Raw = { products: Product[]; pieces: Array<Piece & { bytes?: number }> };
const data = raw as Raw;

export const STORY_LINK = "https://wa.me/5531988551275";
export const STORY_NAME = "FAÇA SEU PEDIDO PELO WHATSAPP";

export const products: Product[] = data.products;
const productOrder = new Map(products.map((p, i) => [p.id, i]));

export const pieces: Piece[] = data.pieces
  .map(({ bytes: _b, ...piece }) => piece)
  .sort((a, b) => {
    if (a.format !== b.format) return a.format === "story" ? -1 : 1;
    const byProduct = (productOrder.get(a.product) ?? 0) - (productOrder.get(b.product) ?? 0);
    if (byProduct) return byProduct;
    return a.id.localeCompare(b.id, "pt");
  });

const pieceMap = new Map(pieces.map((p) => [p.id, p]));
export const pieceById = (id: string) => pieceMap.get(id) ?? null;
export function productOf(piece: Piece): Product {
  return products.find((p) => p.id === piece.product) ?? { id: piece.product, name: piece.product, captions: [] };
}

export function driveId(src: string) {
  return src.split("/d/")[1]?.split(/[?#=]/)[0] ?? "";
}
export const thumb = (src: string, w: number) => {
  const id = driveId(src);
  return id ? `https://lh3.googleusercontent.com/d/${id}=w${w}` : src;
};
export const driveView = (src: string) => `https://drive.google.com/file/d/${driveId(src)}/view`;
export const driveDownload = (src: string) => `https://drive.google.com/uc?export=download&id=${driveId(src)}`;

/* ---------- datas locais "AAAA-MM-DDTHH:mm" (mesmo formato do app original) ---------- */
export function parseAt(at: string): Date {
  const [d, t = "00:00"] = at.split("T");
  const [y, m, day] = d.split("-").map(Number);
  const [h, min] = t.split(":").map(Number);
  return new Date(y, m - 1, day, h, min, 0, 0);
}
const pad = (n: number) => String(n).padStart(2, "0");
export const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const stamp = (d: Date) => `${dayKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** Status simples: programado ou não. Não muda sozinho quando o horário passa. */
export function statusOf(slot: Slot | undefined): Status {
  return slot?.programmed ? "programado" : "sem";
}

export function captionOf(piece: Piece, slot: Slot | undefined) {
  const product = productOf(piece);
  const total = product.captions.length;
  const index = slot?.caption ?? 0;
  const safe = total ? ((index % total) + total) % total : 0;
  const original = product.captions[safe] ?? "";
  const edited = slot?.custom?.[String(safe)];
  return { product, index: safe, text: typeof edited === "string" && edited.trim() ? edited : original, original, total };
}

/** Legenda marcada pela usuária (guardada em custom_captions na chave "selecionada"); null = nenhuma. */
const MARK = "selecionada";
export function markedOf(slot: Slot | undefined): number | null {
  const v = slot?.custom?.[MARK];
  const n = v == null ? NaN : Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
}
export function withMark(custom: Slot["custom"], index: number | null) {
  const next: Record<string, string> = { ...(custom ?? {}) };
  if (index == null) delete next[MARK];
  else next[MARK] = String(index);
  return Object.keys(next).length ? next : null;
}

/** Novo mapa de legendas editadas; texto vazio ou igual ao original volta ao original. */
export function withCustom(custom: Slot["custom"], index: number, text: string, original: string) {
  const next: Record<string, string> = { ...(custom ?? {}) };
  if (!text.trim() || text === original) delete next[String(index)];
  else next[String(index)] = text;
  return Object.keys(next).length ? next : null;
}

/* ---------- legendas editadas antes da sincronização (ficaram só no aparelho) ---------- */
const OLD_CUSTOM = /^postagem\.legenda\.(.+)\.(\d+)$/;
/** Lê e apaga as edições antigas guardadas no aparelho, para migrar uma vez para o Supabase. */
export function takeLocalCustom(): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && OLD_CUSTOM.test(k)) keys.push(k);
    }
    for (const k of keys) {
      const m = OLD_CUSTOM.exec(k);
      const v = localStorage.getItem(k);
      if (m && v && v.trim()) (out[m[1]] ??= {})[m[2]] = v;
    }
    return out;
  } catch {
    return out;
  }
}
export function clearLocalCustom(ids: string[]) {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const m = k ? OLD_CUSTOM.exec(k) : null;
      if (k && m && ids.includes(m[1])) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    /* ignora */
  }
}

/** Mesma regra do app original para legendas gravadas pela distribuição antiga. */
export function normalizeCaption(piece: Piece, stored: number | undefined) {
  const posts = pieces.filter((p) => p.product === piece.product && p.format === "post");
  const spread = Math.max(0, posts.findIndex((p) => p.id === piece.id));
  const total = productOf(piece).captions.length;
  const legacy = total ? spread % total : 0;
  if (stored == null || (legacy !== 0 && stored === legacy)) return 0;
  return stored;
}

/* ---------- armazenamento no aparelho ---------- */
const LOCAL = "iron-grade-v1";
export function loadLocal(): GradeMap {
  try {
    const parsed = JSON.parse(localStorage.getItem(LOCAL) ?? "{}") as Record<string, Partial<Slot>>;
    const map: GradeMap = {};
    for (const [id, s] of Object.entries(parsed ?? {})) {
      if (!s || typeof s !== "object") continue;
      map[id] = {
        at: typeof s.at === "string" ? s.at : null,
        caption: typeof s.caption === "number" ? s.caption : 0,
        programmed: Boolean(s.programmed),
        custom: s.custom && typeof s.custom === "object" ? s.custom : null,
      };
    }
    return map;
  } catch {
    return {};
  }
}
export function saveLocal(map: GradeMap) {
  try {
    localStorage.setItem(LOCAL, JSON.stringify(map));
  } catch {
    /* sem espaço */
  }
}
export function readPref(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
export function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignora */
  }
}
