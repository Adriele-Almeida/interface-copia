import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addDays, addMonths, endOfMonth, endOfWeek, format, isSameDay, isSameMonth, startOfMonth, startOfWeek,
} from "date-fns";
import { ptBR } from "date-fns/locale";
import {
  ArrowDown, ArrowUp, CalendarDays, Check, ChevronLeft, ChevronRight, Copy, Download, ExternalLink,
  LayoutGrid, Link2, List, ListOrdered, Minus, Pencil, Plus, Search, X,
} from "lucide-react";
import {
  STORY_LINK, STORY_NAME, captionOf, dayKey, driveDownload, driveView, loadLocal, normalizeCaption, parseAt,
  pieceById, pieces, productOf, readPref, saveLocal, stamp, statusOf, thumb, writePref,
  type GradeMap, type Piece, type Slot, type Status,
} from "./data";
import { pullFila, pullProgramacao, pushOrder, pushSlot, pushUltima } from "./remote";

type Sync = "carregando" | "salvo" | "salvando" | "offline";
type Tab = "agenda" | "fila";
type Filtro = "tudo" | "post" | "story";

const FORMAT_LABEL = { post: "Post (publicação)", story: "Story (história)" } as const;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/* ---------- cópia com plano B ---------- */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* tenta o plano B */
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px";
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

function useMedia(query: string) {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatch(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return match;
}

function useNow() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 20000);
    return () => window.clearInterval(t);
  }, []);
  return now;
}

/* ====================================================================== */

export default function App() {
  const cardId = new URLSearchParams(window.location.search).get("card");
  const solo = cardId ? pieceById(cardId) : null;
  const now = useNow();
  const desktop = useMedia("(min-width: 1024px)");

  const [map, setMap] = useState<GradeMap>({});
  const [order, setOrder] = useState<string[]>(() => pieces.map((p) => p.id));
  const [released, setReleased] = useState<Record<string, boolean>>({});
  const [lastCaption, setLastCaption] = useState<Record<string, number>>({});
  const [sync, setSync] = useState<Sync>("carregando");
  const [filaReady, setFilaReady] = useState(false);

  const [tab, setTab] = useState<Tab>(() => (readPref("postagem.aba") === "fila" ? "fila" : "agenda"));
  const [day, setDay] = useState<Date>(() => new Date());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [filtro, setFiltro] = useState<Filtro>("tudo");
  const [busca, setBusca] = useState("");
  const [layout, setLayout] = useState<"lista" | "grade">(() => (readPref("postagem.layout") === "grade" ? "grade" : "lista"));
  const [cols, setCols] = useState<number>(() => Number(readPref("postagem.colunas")) || 3);
  const [toast, setToast] = useState<{ text: string; error?: boolean } | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const pending = useRef(0);

  useEffect(() => writePref("postagem.aba", tab), [tab]);
  useEffect(() => writePref("postagem.layout", layout), [layout]);
  useEffect(() => writePref("postagem.colunas", String(cols)), [cols]);

  const notify = useCallback((text: string, error = false) => {
    setToast({ text, error });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2200);
  }, []);

  /* ---- carga inicial: só leitura ---- */
  useEffect(() => {
    let cancel = false;
    const local = loadLocal();
    (async () => {
      let remote: GradeMap = {};
      let online = true;
      try {
        remote = await pullProgramacao();
      } catch {
        online = false;
      }
      if (cancel) return;
      const merged: GradeMap = { ...local, ...remote };
      const next: GradeMap = {};
      for (const piece of pieces) {
        const s = merged[piece.id];
        const programmed = Boolean(s?.programmed);
        next[piece.id] = {
          at: programmed && s?.at ? s.at : null,
          caption: normalizeCaption(piece, s?.caption),
          programmed,
        };
      }
      setMap(next);
      saveLocal(next);
      setSync(online ? "salvo" : "offline");
      try {
        const fila = await pullFila();
        if (cancel) return;
        setOrder(fila.order);
        setReleased(fila.released);
        setLastCaption(fila.lastCaption);
        setFilaReady(true);
      } catch {
        if (!cancel) setSync("offline");
      }
    })();
    return () => {
      cancel = true;
    };
  }, []);

  const track = useCallback((p: Promise<unknown>) => {
    pending.current += 1;
    setSync("salvando");
    p.then(
      () => {
        pending.current -= 1;
        if (pending.current === 0) setSync("salvo");
      },
      () => {
        pending.current -= 1;
        setSync("offline");
      },
    );
  }, []);

  const update = useCallback(
    (id: string, patch: Partial<Slot>) => {
      const prev = map[id] ?? { at: null, caption: 0, programmed: false };
      const slot = { ...prev, ...patch };
      const next = { ...map, [id]: slot };
      setMap(next);
      saveLocal(next);
      track(pushSlot(id, slot));
    },
    [map, track],
  );

  const move = useCallback(
    (id: string, dir: -1 | 1) => {
      const i = order.indexOf(id);
      const to = i + dir;
      if (i < 0 || to < 0 || to >= order.length) return;
      const next = order.slice();
      const [item] = next.splice(i, 1);
      next.splice(to, 0, item);
      setOrder(next);
      if (filaReady) track(pushOrder(next, released));
    },
    [order, filaReady, released, track],
  );

  const chooseCaption = useCallback(
    (piece: Piece, caption: number) => {
      update(piece.id, { caption });
      setLastCaption((c) => ({ ...c, [piece.product]: caption }));
      track(pushUltima(piece.product, caption));
    },
    [track, update],
  );

  const copy = useCallback(
    async (text: string, done: string, selectId?: string, failText?: string): Promise<boolean> => {
      const ok = await copyText(text);
      if (ok) {
        notify(done);
        return true;
      }
      const node = selectId ? document.getElementById(selectId) : null;
      if (node) {
        const r = document.createRange();
        r.selectNodeContents(node);
        const s = window.getSelection();
        s?.removeAllRanges();
        s?.addRange(r);
      }
      notify(failText ?? "Não foi possível copiar sozinho. O texto ficou selecionado para você copiar.", true);
      return false;
    },
    [notify],
  );

  /* ---- derivados ---- */
  const ordered = useMemo(
    () => order.map((id) => pieceById(id)).filter((p): p is Piece => Boolean(p)),
    [order],
  );
  const programmedOn = useCallback(
    (d: Date) => {
      const key = dayKey(d);
      return ordered
        .filter((p) => map[p.id]?.programmed && map[p.id]?.at?.slice(0, 10) === key)
        .sort((a, b) => (map[a.id]?.at ?? "").localeCompare(map[b.id]?.at ?? ""));
    },
    [map, ordered],
  );
  const dayItems = programmedOn(day);
  const firstDraft = ordered.find((p) => statusOf(map[p.id]) === "sem") ?? null;
  const norm = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const filaItems = ordered.filter(
    (p) => (filtro === "tudo" || p.format === filtro) && norm(productOf(p).name).includes(norm(busca.trim())),
  );
  const counts = useMemo(() => {
    const c = { programado: 0, sem: 0 };
    for (const p of pieces) c[statusOf(map[p.id])] += 1;
    return c;
  }, [map]);

  const visible = tab === "agenda" ? dayItems : filaItems;
  const selected =
    (selectedId && pieceById(selectedId)) || (desktop ? visible[0] ?? firstDraft ?? null : null);

  const open = (id: string) => {
    setSelectedId(id);
    if (!desktop) setSheetOpen(true);
  };
  const scheduleNext = () => {
    if (!firstDraft) {
      notify("Todas as peças já estão programadas.");
      return;
    }
    open(firstDraft.id);
  };

  /** Data sugerida para uma peça sem programar: o dia escolhido na agenda, com a hora atual. */
  const suggestedAt = `${dayKey(day)}T${stamp(now).slice(11, 16)}`;

  if (cardId) {
    return solo ? (
      <SoloCard piece={solo} slot={map[solo.id]} legendaParam={new URLSearchParams(window.location.search).get("legenda")} onCopy={copy} toast={toast} />
    ) : (
      <main className="solo">
        <p className="muted">Peça não encontrada.</p>
        <a className="btn" href="/">Abrir a agenda</a>
      </main>
    );
  }

  const editor = selected ? (
    <Editor
      key={selected.id}
      piece={selected}
      slot={map[selected.id]}
      now={now}
      suggestedAt={suggestedAt}
      lastCaption={lastCaption[selected.product]}
      position={order.indexOf(selected.id)}
      total={order.length}
      onCaption={(c) => chooseCaption(selected, c)}
      onAt={(at) => {
        const programmed = Boolean(map[selected.id]?.programmed);
        update(selected.id, { at });
        if (programmed) {
          setDay(parseAt(at));
          notify(`Programado para ${format(parseAt(at), "dd/MM 'às' HH:mm")}`);
        }
      }}
      onToggle={(at, caption) => {
        if (map[selected.id]?.programmed) {
          update(selected.id, { programmed: false });
          notify("Programação removida.");
          return;
        }
        update(selected.id, { at, programmed: true, caption });
        setDay(parseAt(at));
        notify(`Programado para ${format(parseAt(at), "dd/MM 'às' HH:mm")}`);
      }}
      onMove={(dir) => move(selected.id, dir)}
      onCopy={copy}
      onClose={desktop ? undefined : () => setSheetOpen(false)}
    />
  ) : (
    <div className="empty-detail">
      <CalendarDays aria-hidden size={32} strokeWidth={1.5} />
      <p>Escolha uma peça para ver os detalhes.</p>
    </div>
  );

  return (
    <div className="app">
      <a className="skip" href="#conteudo">Pular para o conteúdo</a>
      <header className="topbar">
        <div className="topbar-in">
          <img src="/marca.png" alt="Iron Supply" className="brand" width={113} height={40} />
          <span className="topbar-title">Postagem</span>
          <SyncBadge sync={sync} />
          <button type="button" className="btn btn-primary" onClick={scheduleNext}>
            <Plus aria-hidden size={18} strokeWidth={2} />
            <span>Agendar próxima</span>
          </button>
        </div>
      </header>

      <div className="layout" id="conteudo">
        <section className="col-main" aria-label="Agenda e fila">
          <div className="tabs" role="tablist" aria-label="Visualização">
            <button role="tab" type="button" aria-selected={tab === "agenda"} className={tab === "agenda" ? "on" : ""} onClick={() => setTab("agenda")}>
              <CalendarDays aria-hidden size={18} strokeWidth={1.75} /> Agenda
            </button>
            <button role="tab" type="button" aria-selected={tab === "fila"} className={tab === "fila" ? "on" : ""} onClick={() => setTab("fila")}>
              <ListOrdered aria-hidden size={18} strokeWidth={1.75} /> Fila
              <span className="count tnum">{counts.sem}</span>
            </button>
          </div>

          <p className="summary tnum" aria-live="polite">
            {counts.programado} {counts.programado === 1 ? "programado" : "programados"} · {counts.sem} sem programar
          </p>

          {tab === "agenda" ? (
            <>
              {desktop ? (
                <MonthCalendar day={day} today={now} onDay={setDay} countOn={(d) => programmedOn(d).length} />
              ) : (
                <WeekStrip day={day} today={now} onDay={setDay} countOn={(d) => programmedOn(d).length} />
              )}
              <h2 className="day-title">{cap(format(day, "EEEE, d 'de' MMMM", { locale: ptBR }))}</h2>
              {dayItems.length ? (
                <ul className="cards">
                  {dayItems.map((p) => (
                    <li key={p.id}>
                      <PostCard piece={p} slot={map[p.id]} now={now} active={selected?.id === p.id && desktop} onOpen={() => open(p.id)} onCopy={copy} />
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="empty">
                  <p>Nenhuma postagem programada neste dia.</p>
                  {firstDraft ? (
                    <button type="button" className="btn" onClick={scheduleNext}>
                      <Plus aria-hidden size={18} strokeWidth={1.75} /> Agendar a próxima da fila
                    </button>
                  ) : null}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="toolbar">
                <label className="search">
                  <Search aria-hidden size={18} strokeWidth={1.75} />
                  <span className="sr">Buscar produto</span>
                  <input type="search" placeholder="Buscar produto" value={busca} onChange={(e) => setBusca(e.target.value)} autoComplete="off" />
                </label>
                <div className="row-between">
                  <div className="seg" role="group" aria-label="Filtrar por formato">
                    {(["tudo", "post", "story"] as const).map((f) => (
                      <button key={f} type="button" aria-pressed={filtro === f} onClick={() => setFiltro(f)}>
                        {f === "tudo" ? "Tudo" : f === "post" ? "Post (publicação)" : "Story (história)"}
                      </button>
                    ))}
                  </div>
                  <div className="seg" role="group" aria-label="Modo de exibição">
                    <button type="button" className="ico" aria-pressed={layout === "lista"} aria-label="Lista" onClick={() => setLayout("lista")}>
                      <List aria-hidden size={18} strokeWidth={1.75} />
                    </button>
                    <button type="button" className="ico" aria-pressed={layout === "grade"} aria-label="Grade" onClick={() => setLayout("grade")}>
                      <LayoutGrid aria-hidden size={18} strokeWidth={1.75} />
                    </button>
                    {layout === "grade" ? (
                      <>
                        <button type="button" className="ico" aria-label="Menos colunas" disabled={cols <= 2} onClick={() => setCols((c) => Math.max(2, c - 1))}>
                          <Minus aria-hidden size={18} strokeWidth={1.75} />
                        </button>
                        <button type="button" className="ico" aria-label="Mais colunas" disabled={cols >= 4} onClick={() => setCols((c) => Math.min(4, c + 1))}>
                          <Plus aria-hidden size={18} strokeWidth={1.75} />
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              </div>
              <p className="muted small tnum" aria-live="polite">
                {filaItems.length} {filaItems.length === 1 ? "peça" : "peças"} na ordem da fila
              </p>
              {filaItems.length === 0 ? (
                <div className="empty"><p>Nenhum produto encontrado.</p></div>
              ) : layout === "grade" ? (
                <ul className="grid" style={{ ["--cols" as string]: cols }}>
                  {filaItems.map((p) => (
                    <li key={p.id}>
                      <GridTile piece={p} slot={map[p.id]} now={now} active={selected?.id === p.id && desktop} onOpen={() => open(p.id)} />
                    </li>
                  ))}
                </ul>
              ) : (
                <ul className="cards">
                  {filaItems.map((p) => {
                    const i = order.indexOf(p.id);
                    return (
                      <li key={p.id}>
                        <PostCard
                          piece={p}
                          slot={map[p.id]}
                          now={now}
                          active={selected?.id === p.id && desktop}
                          onOpen={() => open(p.id)}
                          onCopy={copy}
                          onUp={i > 0 ? () => move(p.id, -1) : undefined}
                          onDown={i < order.length - 1 ? () => move(p.id, 1) : undefined}
                        />
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </section>

        {desktop ? <aside className="col-detail" aria-label="Detalhes da peça">{editor}</aside> : null}
      </div>

      {!desktop && sheetOpen && selected ? <Sheet onClose={() => setSheetOpen(false)}>{editor}</Sheet> : null}

      <div className={`toast${toast ? " on" : ""}${toast?.error ? " erro" : ""}`} role="status" aria-live="polite">
        {toast?.text}
      </div>
    </div>
  );
}

/* ====================================================================== */

function SyncBadge({ sync }: { sync: Sync }) {
  const label =
    sync === "carregando" ? "Carregando" : sync === "salvando" ? "Salvando" : sync === "salvo" ? "Salvo" : "Sem conexão: salvo neste aparelho";
  return (
    <span className={`sync sync-${sync}`} role="status" title={label}>
      <span className="dot" aria-hidden />
      <span className="sync-text">{label}</span>
    </span>
  );
}

function StatusChip({ status }: { status: Status }) {
  return status === "programado" ? <span className="chip chip-programado">Programado</span> : null;
}

/** Plano B do iPhone: mostra o link num campo para selecionar e copiar. */
function LinkFallback({ url, onCopy }: { url: string; onCopy: (text: string, done: string) => unknown }) {
  return (
    <div className="link-fallback">
      <input type="text" readOnly value={url} aria-label="Link do card" onFocus={(e) => e.currentTarget.select()} onClick={(e) => e.currentTarget.select()} />
      <button type="button" className="btn btn-sm" onClick={() => onCopy(url, "Link do card copiado")}>
        <Copy aria-hidden size={16} strokeWidth={1.75} /> Copiar
      </button>
    </div>
  );
}

const cardUrl = (piece: Piece, caption: number, nCaptions: number) =>
  `${window.location.origin}/?card=${piece.id}${nCaptions ? `&legenda=${caption + 1}` : ""}`;

function PostCard({
  piece, slot, active, onOpen, onCopy, onUp, onDown,
}: {
  piece: Piece;
  slot: Slot | undefined;
  now: Date;
  active?: boolean;
  onOpen: () => void;
  onCopy: (text: string, done: string) => void;
  onUp?: () => void;
  onDown?: () => void;
}) {
  const { product, text } = captionOf(piece, slot);
  const status = statusOf(slot);
  const story = piece.format === "story";
  const when = slot?.programmed && slot.at ? format(parseAt(slot.at), "dd/MM · HH:mm") : "Sem data";

  return (
    <article className={`card${active ? " active" : ""}`}>
      <button type="button" className="card-main" onClick={onOpen} aria-label={`Abrir ${product.name}, ${FORMAT_LABEL[piece.format]}`}>
        <span className="thumb">
          <DriveImg src={thumb(piece.image, 240)} alt="" loading="lazy" decoding="async" width={96} height={96} />
        </span>
        <span className="card-body">
          <span className="card-top">
            <span className="card-name">{product.name}</span>
            <StatusChip status={status} />
          </span>
          <span className="card-caption">
            {story ? `Adesivo de link: ${STORY_NAME}` : text.split("\n").slice(1).join(" ").replace(/\s+/g, " ").trim()}
          </span>
          <span className="card-meta tnum">
            <span className="card-when">{when}</span>
            <span>Instagram · {FORMAT_LABEL[piece.format]}</span>
          </span>
        </span>
      </button>
      <div className="card-actions">
        {story ? (
          <button type="button" className="btn btn-sm" onClick={() => onCopy(STORY_LINK, "Link copiado")}>
            <Link2 aria-hidden size={16} strokeWidth={1.75} /> Copiar link
          </button>
        ) : (
          <button type="button" className="btn btn-sm" onClick={() => onCopy(text, `Legenda copiada: ${product.name}`)}>
            <Copy aria-hidden size={16} strokeWidth={1.75} /> Copiar legenda
          </button>
        )}
        <button type="button" className="btn btn-sm" onClick={onOpen}>
          <Pencil aria-hidden size={16} strokeWidth={1.75} /> Editar
        </button>
        {onUp || onDown ? (
          <span className="reorder">
            <button type="button" className="btn btn-sm ico" aria-label={`Subir ${product.name} na fila`} disabled={!onUp} onClick={onUp}>
              <ArrowUp aria-hidden size={16} strokeWidth={1.75} />
            </button>
            <button type="button" className="btn btn-sm ico" aria-label={`Descer ${product.name} na fila`} disabled={!onDown} onClick={onDown}>
              <ArrowDown aria-hidden size={16} strokeWidth={1.75} />
            </button>
          </span>
        ) : null}
      </div>
    </article>
  );
}

function GridTile({ piece, slot, active, onOpen }: { piece: Piece; slot: Slot | undefined; now: Date; active?: boolean; onOpen: () => void }) {
  const product = productOf(piece);
  const status = statusOf(slot);
  return (
    <button type="button" className={`tile${active ? " active" : ""}`} onClick={onOpen} aria-label={`Abrir ${product.name}, ${FORMAT_LABEL[piece.format]}${status === "programado" ? ", Programado" : ""}`}>
      <span className="tile-img">
        <DriveImg src={thumb(piece.image, 480)} alt="" loading="lazy" decoding="async" />
      </span>
      <span className="tile-name">{product.name}</span>
      <span className="tile-meta">
        <span className="muted small">{piece.format === "story" ? "Story (história)" : "Post (publicação)"}</span>
        <StatusChip status={status} />
      </span>
    </button>
  );
}

/* ---------- calendário ---------- */

function WeekStrip({ day, today, onDay, countOn }: { day: Date; today: Date; onDay: (d: Date) => void; countOn: (d: Date) => number }) {
  const start = addDays(startOfWeek(day, { weekStartsOn: 1 }), -7);
  const days = Array.from({ length: 21 }, (_, i) => addDays(start, i));
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = ref.current;
    const monday = strip?.children[7] as HTMLElement | undefined;
    if (strip && monday) strip.scrollLeft = monday.offsetLeft;
  }, [day]);
  return (
    <div className="week">
      <div className="week-head">
        <button type="button" className="btn ico" aria-label="Semana anterior" onClick={() => onDay(addDays(day, -7))}>
          <ChevronLeft aria-hidden size={20} strokeWidth={1.75} />
        </button>
        <p className="week-title">{cap(format(day, "MMMM yyyy", { locale: ptBR }))}</p>
        <button type="button" className="btn btn-sm" onClick={() => onDay(new Date())} disabled={isSameDay(day, today)}>Hoje</button>
        <button type="button" className="btn ico" aria-label="Próxima semana" onClick={() => onDay(addDays(day, 7))}>
          <ChevronRight aria-hidden size={20} strokeWidth={1.75} />
        </button>
      </div>
      <div className="strip" ref={ref} role="group" aria-label="Dias">
        {days.map((d) => {
          const n = countOn(d);
          const sel = isSameDay(d, day);
          return (
            <button
              key={dayKey(d)}
              type="button"
              className={`strip-day${sel ? " sel" : ""}${isSameDay(d, today) ? " today" : ""}`}
              aria-current={sel ? "date" : undefined}
              aria-label={`${format(d, "EEEE, d 'de' MMMM", { locale: ptBR })}${n ? `, ${n} ${n === 1 ? "postagem" : "postagens"}` : ""}`}
              onClick={() => onDay(d)}
            >
              <span className="wd">{format(d, "EEEEEE", { locale: ptBR })}</span>
              <span className="dn tnum">{format(d, "d")}</span>
              <span className={`pip${n ? " has" : ""}`} aria-hidden />
            </button>
          );
        })}
      </div>
    </div>
  );
}

function MonthCalendar({ day, today, onDay, countOn }: { day: Date; today: Date; onDay: (d: Date) => void; countOn: (d: Date) => number }) {
  const start = startOfWeek(startOfMonth(day), { weekStartsOn: 1 });
  const end = endOfWeek(endOfMonth(day), { weekStartsOn: 1 });
  const days: Date[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) days.push(d);
  const weekdays = ["seg", "ter", "qua", "qui", "sex", "sáb", "dom"];
  return (
    <div className="month">
      <div className="week-head">
        <button type="button" className="btn ico" aria-label="Mês anterior" onClick={() => onDay(startOfMonth(addMonths(day, -1)))}>
          <ChevronLeft aria-hidden size={20} strokeWidth={1.75} />
        </button>
        <p className="week-title">{cap(format(day, "MMMM yyyy", { locale: ptBR }))}</p>
        <button type="button" className="btn btn-sm" onClick={() => onDay(new Date())} disabled={isSameDay(day, today)}>Hoje</button>
        <button type="button" className="btn ico" aria-label="Próximo mês" onClick={() => onDay(startOfMonth(addMonths(day, 1)))}>
          <ChevronRight aria-hidden size={20} strokeWidth={1.75} />
        </button>
      </div>
      <div className="month-grid" role="group" aria-label="Dias do mês">
        {weekdays.map((w) => (
          <span key={w} className="month-wd" aria-hidden>{w}</span>
        ))}
        {days.map((d) => {
          const n = countOn(d);
          const sel = isSameDay(d, day);
          return (
            <button
              key={dayKey(d)}
              type="button"
              className={`month-day tnum${sel ? " sel" : ""}${isSameDay(d, today) ? " today" : ""}${isSameMonth(d, day) ? "" : " out"}`}
              aria-current={sel ? "date" : undefined}
              aria-label={`${format(d, "d 'de' MMMM", { locale: ptBR })}${n ? `, ${n} ${n === 1 ? "postagem" : "postagens"}` : ""}`}
              onClick={() => onDay(d)}
            >
              {format(d, "d")}
              {n ? <span className="month-n">{n}</span> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/* ---------- detalhe / edição ---------- */

function Editor({
  piece, slot, suggestedAt, lastCaption, position, total, onCaption, onAt, onToggle, onMove, onCopy, onClose,
}: {
  piece: Piece;
  slot: Slot | undefined;
  now: Date;
  suggestedAt: string;
  lastCaption?: number;
  position: number;
  total: number;
  onCaption: (c: number) => void;
  onAt: (at: string) => void;
  onToggle: (at: string, caption: number) => void;
  onMove: (dir: -1 | 1) => void;
  onCopy: (text: string, done: string, selectId?: string, failText?: string) => Promise<boolean>;
  onClose?: () => void;
}) {
  // Peça sem programar abre sempre na legenda 1; peça programada mostra a legenda salva.
  const [capIdx, setCapIdx] = useState(() => (slot?.programmed ? captionOf(piece, slot).index : 0));
  const { product, index, text, total: nCaptions } = captionOf(piece, { at: null, programmed: false, caption: capIdx });
  const chooseCap = (c: number) => {
    setCapIdx(c);
    onCaption(c);
  };
  const [fallback, setFallback] = useState<string | null>(null);
  const status = statusOf(slot);
  const programmed = status === "programado";
  const story = piece.format === "story";
  const value = slot?.at || suggestedAt;
  const date = value.slice(0, 10);
  const time = value.slice(11, 16);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (onClose) closeRef.current?.focus();
  }, [onClose]);

  return (
    <div className="editor">
      <div className="editor-head">
        <div>
          <h2 className="editor-title">{product.name}</h2>
          <p className="editor-sub">
            <span className="muted">Instagram · {FORMAT_LABEL[piece.format]}</span>
            <StatusChip status={status} />
          </p>
        </div>
        {onClose ? (
          <button ref={closeRef} type="button" className="btn ico" aria-label="Fechar" onClick={onClose}>
            <X aria-hidden size={20} strokeWidth={1.75} />
          </button>
        ) : null}
      </div>

      <div className={`preview${story ? " preview-story" : ""}`}>
        <DriveImg src={thumb(piece.image, 960)} alt={`${product.name}, ${FORMAT_LABEL[piece.format]}`} decoding="async" />
      </div>
      <div className="btn-row">
        <a className="btn" href={driveDownload(piece.image)}>
          <Download aria-hidden size={18} strokeWidth={1.75} /> Baixar imagem
        </a>
        <a className="btn" href={driveView(piece.image)} target="_blank" rel="noopener noreferrer">
          <ExternalLink aria-hidden size={18} strokeWidth={1.75} /> Abrir no Drive
        </a>
      </div>

      {story ? (
        <section className="block" aria-labelledby="adesivo">
          <h3 id="adesivo" className="block-title">Adesivo de link do story (história)</h3>
          <div className="field-box">
            <span className="muted small">Link</span>
            <span className="break" id="story-link">{STORY_LINK}</span>
            <button type="button" className="btn btn-sm" onClick={() => onCopy(STORY_LINK, "Link copiado", "story-link")}>
              <Copy aria-hidden size={16} strokeWidth={1.75} /> Copiar link
            </button>
          </div>
          <div className="field-box">
            <span className="muted small">Nome personalizado</span>
            <span id="story-name">{STORY_NAME}</span>
            <button type="button" className="btn btn-sm" onClick={() => onCopy(STORY_NAME, "Nome copiado", "story-name")}>
              <Copy aria-hidden size={16} strokeWidth={1.75} /> Copiar nome
            </button>
          </div>
        </section>
      ) : (
        <section className="block" aria-labelledby="legenda">
          <div className="row-between">
            <h3 id="legenda" className="block-title">Legenda</h3>
            {nCaptions > 1 ? (
              <div className="switch">
                <button type="button" className="btn ico" aria-label="Legenda anterior" onClick={() => chooseCap((index - 1 + nCaptions) % nCaptions)}>
                  <ChevronLeft aria-hidden size={18} strokeWidth={1.75} />
                </button>
                <span className="tnum small" aria-live="polite">{index + 1} de {nCaptions}</span>
                <button type="button" className="btn ico" aria-label="Próxima legenda" onClick={() => chooseCap((index + 1) % nCaptions)}>
                  <ChevronRight aria-hidden size={18} strokeWidth={1.75} />
                </button>
              </div>
            ) : null}
          </div>
          {typeof lastCaption === "number" && nCaptions > 1 ? (
            <p className="muted small tnum">Última legenda usada deste produto: {lastCaption + 1}</p>
          ) : null}
          <p className="caption" id="caption-text">{text}</p>
          <button type="button" className="btn btn-block" onClick={() => onCopy(text, "Legenda copiada", "caption-text")}>
            <Copy aria-hidden size={18} strokeWidth={1.75} /> Copiar legenda
          </button>
        </section>
      )}

      <section className="block" aria-labelledby="quando">
        <h3 id="quando" className="block-title">Quando postar</h3>
        <div className="when">
          <label>
            <span className="muted small">Data</span>
            <input type="date" className="tnum" value={date} onChange={(e) => e.target.value && onAt(`${e.target.value}T${time}`)} />
          </label>
          <label>
            <span className="muted small">Hora</span>
            <input type="time" className="tnum" value={time} onChange={(e) => e.target.value && onAt(`${date}T${e.target.value}`)} />
          </label>
        </div>
        <button type="button" className="btn btn-toggle" aria-pressed={programmed} onClick={() => onToggle(value, index)}>
          {programmed ? <Check aria-hidden size={18} strokeWidth={2.25} /> : null} Programado
        </button>
      </section>

      <section className="block" aria-labelledby="fila-t">
        <h3 id="fila-t" className="block-title">Fila</h3>
        <div className="btn-row">
          <span className="muted small tnum">Posição {position + 1} de {total}</span>
          <button type="button" className="btn btn-sm" disabled={position <= 0} onClick={() => onMove(-1)}>
            <ArrowUp aria-hidden size={16} strokeWidth={1.75} /> Subir
          </button>
          <button type="button" className="btn btn-sm" disabled={position >= total - 1} onClick={() => onMove(1)}>
            <ArrowDown aria-hidden size={16} strokeWidth={1.75} /> Descer
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={async () => {
              const url = cardUrl(piece, index, nCaptions);
              const ok = await onCopy(url, "Link do card copiado", undefined, "Não foi possível copiar sozinho. Copie o link no campo abaixo.");
              setFallback(ok ? null : url);
            }}
          >
            <Link2 aria-hidden size={16} strokeWidth={1.75} /> Copiar link do card
          </button>
        </div>
        {fallback ? <LinkFallback url={fallback} onCopy={onCopy} /> : null}
      </section>
    </div>
  );
}

function Sheet({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prevFocus = document.activeElement as HTMLElement | null;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "Tab" && ref.current) {
        const f = ref.current.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], input");
        if (!f.length) return;
        const first = f[0];
        const last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
      prevFocus?.focus?.();
    };
  }, [onClose]);
  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-label="Detalhes da peça" ref={ref}>
      {children}
    </div>
  );
}

function SoloCard({
  piece, slot, legendaParam, onCopy, toast,
}: {
  piece: Piece;
  slot: Slot | undefined;
  legendaParam: string | null;
  onCopy: (text: string, done: string, selectId?: string, failText?: string) => Promise<boolean>;
  toast: { text: string; error?: boolean } | null;
}) {
  const nAll = productOf(piece).captions.length;
  const param = Number(legendaParam);
  const valid = Number.isInteger(param) && param >= 1 && param <= nAll;
  // Escolha feita aqui não grava no Supabase; sem escolha, segue a legenda salva da peça.
  const [chosen, setChosen] = useState<number | null>(valid ? param - 1 : null);
  const saved = captionOf(piece, slot).index;
  const { product, index, text, total: nCaptions } = captionOf(piece, { at: null, programmed: false, caption: chosen ?? saved });
  const [fallback, setFallback] = useState<string | null>(null);
  const story = piece.format === "story";
  const url = cardUrl(piece, index, nCaptions);

  const choose = (c: number) => {
    const y = window.scrollY;
    setChosen(c);
    setFallback(null);
    const u = new URL(window.location.href);
    u.searchParams.set("legenda", String(c + 1));
    window.history.replaceState(null, "", u.toString());
    requestAnimationFrame(() => window.scrollTo(0, y));
  };
  const copyLink = async () => {
    const ok = await onCopy(url, "Link do card copiado", undefined, "Não foi possível copiar sozinho. Copie o link no campo abaixo.");
    setFallback(ok ? null : url);
  };

  return (
    <main className="solo">
      <img src="/marca.png" alt="Iron Supply" className="brand" width={113} height={40} />
      <div className={`preview${story ? " preview-story" : ""}`}>
        <DriveImg src={thumb(piece.image, 960)} alt={`${product.name}, ${FORMAT_LABEL[piece.format]}`} />
      </div>
      <h1 className="editor-title">{product.name}</h1>
      <p className="muted small">Instagram · {FORMAT_LABEL[piece.format]}</p>
      <div className="btn-row">
        <a className="btn" href={driveDownload(piece.image)}>
          <Download aria-hidden size={18} strokeWidth={1.75} /> Baixar imagem
        </a>
        {story ? (
          <>
            <button type="button" className="btn" onClick={() => onCopy(STORY_LINK, "Link copiado")}>
              <Copy aria-hidden size={18} strokeWidth={1.75} /> Copiar link
            </button>
            <button type="button" className="btn" onClick={() => onCopy(STORY_NAME, "Nome copiado")}>
              <Copy aria-hidden size={18} strokeWidth={1.75} /> Copiar nome
            </button>
          </>
        ) : (
          <button type="button" className="btn btn-primary" onClick={() => onCopy(text, "Legenda copiada", "caption-text")}>
            <Copy aria-hidden size={18} strokeWidth={1.75} /> Copiar legenda
          </button>
        )}
        <button type="button" className="btn" onClick={copyLink}>
          <Link2 aria-hidden size={18} strokeWidth={1.75} /> Copiar link do card
        </button>
      </div>
      {fallback ? <LinkFallback url={fallback} onCopy={onCopy} /> : null}
      {story ? (
        <div className="block">
          <p className="block-title">Adesivo de link do story (história)</p>
          <p className="break">{STORY_LINK}</p>
          <p>{STORY_NAME}</p>
        </div>
      ) : (
        <>
          {nCaptions > 1 ? (
            <div className="row-between">
              <p className="block-title">Legenda</p>
              <div className="switch">
                <button type="button" className="btn ico" aria-label="Legenda anterior" onClick={() => choose((index - 1 + nCaptions) % nCaptions)}>
                  <ChevronLeft aria-hidden size={18} strokeWidth={1.75} />
                </button>
                <span className="tnum small" aria-live="polite">{index + 1} de {nCaptions}</span>
                <button type="button" className="btn ico" aria-label="Próxima legenda" onClick={() => choose((index + 1) % nCaptions)}>
                  <ChevronRight aria-hidden size={18} strokeWidth={1.75} />
                </button>
              </div>
            </div>
          ) : null}
          <p className="caption" id="caption-text">{text}</p>
        </>
      )}
      <div className={`toast${toast ? " on" : ""}${toast?.error ? " erro" : ""}`} role="status" aria-live="polite">{toast?.text}</div>
    </main>
  );
}

/** Imagem do Drive sem enviar o endereço de origem (o Google recusa a imagem quando recebe). */
function DriveImg(props: React.ImgHTMLAttributes<HTMLImageElement>) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span className="img-fail" role="img" aria-label={props.alt || "Prévia indisponível"}>
        <span aria-hidden>Prévia indisponível</span>
      </span>
    );
  }
  return <img {...props} referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}
