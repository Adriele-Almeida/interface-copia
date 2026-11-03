import { pieces, type GradeMap, type Slot } from "./data";

/* Mesmo projeto e mesma chave publicável usados pelo app iron-supply-programacao. */
const URL = "https://uptzkgvfdycxlqnsgokl.supabase.co/rest/v1";
const KEY = "sb_publishable_9mJj4mF2-IJ5Y5WlSIkp7A_G9a9-f5e";

function headers(write = false): HeadersInit {
  return {
    apikey: KEY,
    Authorization: `Bearer ${KEY}`,
    "Content-Type": "application/json",
    ...(write ? { Prefer: "resolution=merge-duplicates,return=minimal" } : {}),
  };
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${URL}/${path}`, { headers: headers() });
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as T;
}

async function upsert(table: string, body: unknown) {
  const res = await fetch(`${URL}/${table}`, { method: "POST", headers: headers(true), body: JSON.stringify(body) });
  if (!res.ok) throw new Error(String(res.status));
}

type ProgRow = { piece_id: string; scheduled_at: string | null; caption_index: number | null; programmed: boolean | null };
type FilaRow = { piece_id: string; position: number; released: boolean };
type UltimaRow = { product_id: string; caption_index: number };

export async function pullProgramacao(): Promise<GradeMap> {
  const rows = await get<ProgRow[]>("programacao_iron_supply?select=piece_id,scheduled_at,caption_index,programmed");
  const map: GradeMap = {};
  for (const r of rows) map[r.piece_id] = { at: r.scheduled_at, caption: r.caption_index ?? 0, programmed: Boolean(r.programmed) };
  return map;
}

export async function pullFila() {
  const [rows, last] = await Promise.all([
    get<FilaRow[]>("fila_iron_supply?select=piece_id,position,released&order=position.asc"),
    get<UltimaRow[]>("ultima_legenda_iron_supply?select=product_id,caption_index"),
  ]);
  const known = new Set(pieces.map((p) => p.id));
  const saved = rows.filter((r) => known.has(r.piece_id)).sort((a, b) => a.position - b.position).map((r) => r.piece_id);
  const order = [...saved, ...pieces.map((p) => p.id).filter((id) => !saved.includes(id))];
  const released: Record<string, boolean> = {};
  for (const r of rows) if (r.released) released[r.piece_id] = true;
  const lastCaption: Record<string, number> = {};
  for (const r of last) lastCaption[r.product_id] = r.caption_index;
  return { order, released, lastCaption };
}

/** Grava só a peça alterada (o original regravava todas as peças a cada abertura). */
export function pushSlot(pieceId: string, slot: Slot) {
  return upsert("programacao_iron_supply", {
    piece_id: pieceId,
    scheduled_at: slot.at,
    caption_index: slot.caption,
    programmed: slot.programmed,
    updated_at: new Date().toISOString(),
  });
}

/** Grava a ordem da fila, mantendo o campo "released" como estava. */
export function pushOrder(order: string[], released: Record<string, boolean>) {
  const now = new Date().toISOString();
  return upsert(
    "fila_iron_supply",
    order.map((id, position) => ({ piece_id: id, position, released: Boolean(released[id]), updated_at: now })),
  );
}

export function pushUltima(productId: string, caption: number) {
  return upsert("ultima_legenda_iron_supply", { product_id: productId, caption_index: caption, updated_at: new Date().toISOString() });
}
