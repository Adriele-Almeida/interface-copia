import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  addDays, addMonths, endOfMonth, endOfWeek, format, isSameDay, isSameMonth, startOfMonth, startOfWeek,
} from "date-fns";
import { ptBR } from "date-fns/locale";
import {
  CalendarDays, Check, ChevronLeft, Circle, ChevronRight, Copy, Download, ExternalLink,
  LayoutGrid, Link2, List, Minus, Pencil, Plus, Search, Trash2, X,
} from "lucide-react";
import {
  STORY_LINK, STORY_NAME, captionOf, clearLocalCustom, markedOf, withMark, takeLocalCustom, withCustom, dayKey, driveDownload, driveView, loadLocal, normalizeCaption, parseAt,
  pieceById, pieces, productOf, readPref, saveLocal, stamp, statusOf, thumb, writePref,
  type GradeMap, type Piece, type Slot, type Status,
} from "./data";
import { pullFila, pullProgramacao, pushSlot, pushUltima, subscribeProgramacao } from "./remote";
import catalog from "./catalog.json";

type Sync = "carregando" | "salvo" | "salvando" | "offline";
type Tab = "agenda" | "programados";
type Filtro = "tudo" | "post" | "story" | "programados";
type Vista = "mes" | "semana" | "dia";

const FORMAT_LABEL = { post: "Post", story: "Story" } as const;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// O catálogo é estático. A exclusão é sincronizada junto à programação da peça.
const DELETED = "excluida";
const isDeleted = (slot: Slot | undefined) => slot?.custom?.[DELETED] === "1";

const postsByProduct = new Map<string, Piece[]>();
for (const piece of pieces) {
  if (piece.format !== "post") continue;
  const group = postsByProduct.get(piece.product);
  if (group) group.push(piece);
  else postsByProduct.set(piece.product, [piece]);
}

const captionAssignments: Partial<Record<string, number>> = catalog.postCaptionAssignments;

function distributeCaptions(slots: GradeMap) {
  const choices = new Map<string, number[]>();
  for (const group of postsByProduct.values()) {
    const active = group.filter((piece) => !isDeleted(slots[piece.id]));
    if (active.length === 0) continue;
    const total = productOf(active[0]).captions.length;
    const unused = new Set(Array.from({ length: total }, (_, index) => index));

    for (const piece of active) {
      const index = captionAssignments[piece.id];
      if (index != null && unused.delete(index)) choices.set(piece.id, [index]);
    }

    for (const piece of active) {
      if (choices.has(piece.id)) continue;
      const next = unused.values().next();
      if (next.done) continue;
      choices.set(piece.id, [next.value]);
      unused.delete(next.value);
    }

    choices.get(active[active.length - 1].id)?.push(...unused);
  }
  return choices;
}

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

/** Normaliza uma peça vinda do aparelho ou do Supabase. */
function toSlot(piece: Piece, s: Slot | undefined): Slot {
  const programmed = Boolean(s?.programmed);
  return {
    at: programmed && s?.at ? s.at : null,
    caption: normalizeCaption(piece, s?.caption),
    programmed,
    custom: s?.custom ?? null,
  };
}

/* ====================================================================== */

export default function App() {
  const cardId = new URLSearchParams(window.location.search).get("card");
  const solo = cardId ? pieceById(cardId) : null;
  const now = useNow();
  const desktop = useMedia("(min-width: 1024px)");

  const [map, setMap] = useState<GradeMap>(loadLocal);
  const [order, setOrder] = useState<string[]>(() => pieces.map((p) => p.id));
  const [, setSync] = useState<Sync>("carregando");

  const [tab, setTab] = useState<Tab>("programados");
  const [day, setDay] = useState<Date>(() => new Date());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [filtro, setFiltro] = useState<Filtro>("tudo");
  const [busca, setBusca] = useState("");
  const [buscaOpen, setBuscaOpen] = useState(false);
  const [layout, setLayout] = useState<"lista" | "grade">("grade");
  const [vista, setVista] = useState<Vista>("mes");
  const [listaDia, setListaDia] = useState<boolean>(() => readPref("postagem.listaDia") === "1");
  const [cols, setCols] = useState<number>(() => Number(readPref("postagem.colunas")) || 3);
  const [toast, setToast] = useState<{ text: string; error?: boolean } | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const pending = useRef(0);

  useEffect(() => writePref("postagem.colunas", String(cols)), [cols]);
  useEffect(() => writePref("postagem.listaDia", listaDia ? "1" : "0"), [listaDia]);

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
      for (const piece of pieces) next[piece.id] = toSlot(piece, merged[piece.id]);
      // Migra uma vez as legendas editadas que ficaram só neste aparelho (versão anterior).
      const old = online ? takeLocalCustom() : {};
      const moved = Object.keys(old).filter((id) => next[id]);
      for (const id of moved) next[id] = { ...next[id], custom: { ...old[id], ...(next[id].custom ?? {}) } };
      setMap(next);
      saveLocal(next);
      setSync(online ? "salvo" : "offline");
      if (moved.length) {
        Promise.all(moved.map((id) => pushSlot(id, next[id]))).then(
          () => clearLocalCustom(moved),
          () => setSync("offline"),
        );
      }
      try {
        const fila = await pullFila();
        if (cancel) return;
        setOrder(fila.order);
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

  /* ---- gravação com nova tentativa e atualização vinda de outros aparelhos ---- */
  const mapRef = useRef(map);
  mapRef.current = map;
  const failed = useRef(new Set<string>());
  const wroteAt = useRef(new Map<string, number>());
  const activeWrites = useRef(new Map<string, Promise<void>>());
  const push = useCallback(
    (id: string, slot: Slot) => {
      wroteAt.current.set(id, Date.now());
      const pending = activeWrites.current.get(id);
      const p = pending ? pending.catch(() => undefined).then(() => pushSlot(id, slot)) : pushSlot(id, slot);
      activeWrites.current.set(id, p);
      const clear = () => {
        if (activeWrites.current.get(id) === p) activeWrites.current.delete(id);
      };
      p.then(clear, clear);
      p.then(
        () => failed.current.delete(id),
        () => failed.current.add(id),
      );
      track(p);
    },
    [track],
  );
  const update = useCallback(
    (id: string, patch: Partial<Slot>) => {
      const prev = map[id] ?? { at: null, caption: 0, programmed: false };
      const slot = { ...prev, ...patch };
      const next = { ...map, [id]: slot };
      setMap(next);
      saveLocal(next);
      push(id, slot);
    },
    [map, push],
  );
  /** Aplica dados do Supabase sem mexer na rolagem; ignora peças com gravação pendente ou recente. */
  const applyRemote = useCallback((remote: GradeMap) => {
    setMap((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const [id, raw] of Object.entries(remote)) {
        const piece = pieceById(id);
        if (!piece || failed.current.has(id) || Date.now() - (wroteAt.current.get(id) ?? 0) < 4000) continue;
        const slot = toSlot(piece, raw);
        if (JSON.stringify(slot) !== JSON.stringify(prev[id])) {
          next[id] = slot;
          changed = true;
        }
      }
      if (!changed) return prev;
      saveLocal(next);
      return next;
    });
  }, []);
  useEffect(() => {
    const flush = () => {
      for (const id of Array.from(failed.current)) {
        const slot = mapRef.current[id];
        if (slot) push(id, slot);
      }
    };
    const refetch = () => {
      if (document.visibilityState !== "visible") return;
      flush();
      pullProgramacao().then(applyRemote, () => undefined);
    };
    const stop = subscribeProgramacao((id, slot) => applyRemote({ [id]: slot }));
    window.addEventListener("online", flush);
    window.addEventListener("focus", refetch);
    document.addEventListener("visibilitychange", refetch);
    return () => {
      stop();
      window.removeEventListener("online", flush);
      window.removeEventListener("focus", refetch);
      document.removeEventListener("visibilitychange", refetch);
    };
  }, [applyRemote, push]);

  const deletePiece = async (piece: Piece) => {
    if (deletingId) return;
    setDeletingId(piece.id);
    try {
      await activeWrites.current.get(piece.id)?.catch(() => undefined);
      const slot = toSlot(piece, mapRef.current[piece.id]);
      const removed = { ...slot, custom: { ...slot.custom, [DELETED]: "1" } };
      await pushSlot(piece.id, removed);
      failed.current.delete(piece.id);
      wroteAt.current.set(piece.id, Date.now());
      const next = { ...mapRef.current, [piece.id]: removed };
      setMap(next);
      saveLocal(next);
      setSelectedId((id) => id === piece.id ? null : id);
      setSheetOpen(false);
      notify("Peça excluída.");
    } catch {
      notify("Não foi possível excluir a peça. Tente novamente.", true);
    } finally {
      setDeletingId(null);
    }
  };

  const markCaption = useCallback(
    (piece: Piece, caption: number) => {
      const custom = withMark(map[piece.id]?.custom, caption);
      update(piece.id, { custom, caption });
      track(pushUltima(piece.product, caption));
    },
    [map, track, update],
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
    () => order.filter((id) => !isDeleted(map[id])).map((id) => pieceById(id)).filter((p): p is Piece => Boolean(p)),
    [map, order],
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
  const norm = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  // Sem fila: programadas por data e hora; depois as sem programar, na ordem de sempre.
  const byDate = useMemo(() => {
    const prog = ordered
      .filter((p) => map[p.id]?.programmed && map[p.id]?.at)
      .sort((a, b) => (map[a.id]?.at ?? "").localeCompare(map[b.id]?.at ?? ""));
    const rest = ordered.filter((p) => !(map[p.id]?.programmed && map[p.id]?.at));
    return [...prog, ...rest];
  }, [map, ordered]);
  const pecasItems = byDate.filter(
    (p) =>
      (filtro === "tudo" || (filtro === "programados" ? statusOf(map[p.id]) === "programado" : p.format === filtro)) &&
      norm(productOf(p).name).includes(norm(busca.trim())),
  );
  const byFormat = { post: new Map<string, Piece[]>(), story: new Map<string, Piece[]>() };
  for (const piece of pecasItems) {
    const groups = byFormat[piece.format];
    const group = groups.get(piece.product);
    if (group) group.push(piece);
    else groups.set(piece.product, [piece]);
  }
  const captionsByPiece = useMemo(() => distributeCaptions(map), [map]);
  const assignedCaption = (piece: Piece) => {
    const marked = markedOf(map[piece.id]);
    if (piece.format === "story") return marked ?? 0;
    const options = captionsByPiece.get(piece.id);
    return marked != null && options?.includes(marked) ? marked : options?.[0] ?? 0;
  };
  const nProgramados = useMemo(() => ordered.filter((p) => statusOf(map[p.id]) === "programado").length, [map, ordered]);

  const selected = selectedId && !isDeleted(map[selectedId]) ? pieceById(selectedId) : null;

  const closeSheet = useCallback(() => setSheetOpen(false), []);
  const closeDetail = useCallback(() => setSelectedId(null), []);
  /** Logo: volta à página inicial (Programados, Tudo, grade), fecha o editor, sem recarregar. */
  const goHome = () => {
    setSheetOpen(false);
    setSelectedId(null);
    setTab("programados");
    setFiltro("tudo");
    setLayout("grade");
    setBusca("");
    setBuscaOpen(false);
    window.scrollTo(0, 0);
  };

  const open = (id: string) => {
    setSelectedId(id);
    if (!desktop) setSheetOpen(true);
  };

  /** Data sugerida para uma peça sem programar: o dia escolhido na agenda, com a hora atual. */
  const suggestedAt = `${dayKey(day)}T${stamp(now).slice(11, 16)}`;

  if (cardId) {
    return solo && !isDeleted(map[solo.id]) ? (
      <SoloCard
        piece={solo}
        captionIndex={assignedCaption(solo)}
        slot={(() => {
          const original = map[solo.id];
          const requested = new URLSearchParams(window.location.search).get("data");
          // Card personalizado: data escolhida na aprovação, isolada da programação original.
          if (solo.format !== "post" || !requested || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(requested)) return original;
          const date = parseAt(requested);
          if (Number.isNaN(date.getTime()) || stamp(date) !== requested) return original;
          return { ...original, at: requested, programmed: true, caption: original?.caption ?? 0 };
        })()}
        legendaParam={new URLSearchParams(window.location.search).get("legenda")}
        onCopy={copy}
        toast={toast}
      />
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
      captionIndex={assignedCaption(selected)}
      captionChoices={captionsByPiece.get(selected.id) ?? []}
      slot={map[selected.id]}
      now={now}
      suggestedAt={suggestedAt}
      onMark={(c) => markCaption(selected, c)}
      onAt={(at) => {
        const programmed = Boolean(map[selected.id]?.programmed);
        update(selected.id, { at });
        if (programmed) {
          setDay(parseAt(at));
          notify(`Programado para ${format(parseAt(at), "dd/MM 'às' HH:mm")}`);
        }
      }}
      onCustom={(index, text, original) => update(selected.id, { custom: withCustom(map[selected.id]?.custom, index, text, original) })}
      onToggle={(at) => {
        if (map[selected.id]?.programmed) {
          update(selected.id, { programmed: false });
          notify("Programação removida.");
          return;
        }
        update(selected.id, { at, programmed: true });
        setDay(parseAt(at));
        notify(`Programado para ${format(parseAt(at), "dd/MM 'às' HH:mm")}`);
      }}
      onCopy={copy}
      onClose={desktop ? closeDetail : closeSheet}
      onDelete={() => deletePiece(selected)}
      deleting={deletingId === selected.id}
    />
  ) : null;

  const dayList = (
    <>
      <h2 className="day-title">{cap(format(day, "EEEE, d 'de' MMMM", { locale: ptBR }))}</h2>
      {dayItems.length ? (
        <ul className="cards">
          {dayItems.map((p) => (
            <li key={p.id}>
              <PostCard piece={p} captionIndex={assignedCaption(p)} slot={map[p.id]} now={now} active={selected?.id === p.id && desktop} onOpen={() => open(p.id)} onCopy={copy} />
            </li>
          ))}
        </ul>
      ) : (
        <div className="empty">
          <p>Nenhuma postagem programada neste dia.</p>
        </div>
      )}
    </>
  );

  return (
    <div className="app">
      <a className="skip" href="#conteudo">Pular para o conteúdo</a>
      <header className="topbar">
        <div className="topbar-in">
          <span className="topbar-title">Postagem</span>
          <button type="button" className="brand-btn" aria-label="Página inicial" onClick={goHome}>
            <img src="/marca.png" alt="" className="brand" width={113} height={40} />
          </button>
          <span className="topbar-spacer" aria-hidden />
        </div>
      </header>

      <div className={`layout${desktop && editor ? " has-detail" : ""}`} id="conteudo">
        <section className="col-main" aria-label="Agenda e peças">
          <div className="tabs" role="tablist" aria-label="Visualização">
            <button role="tab" type="button" aria-selected={tab === "agenda"} className={tab === "agenda" ? "on" : ""} onClick={() => setTab("agenda")}>
              <CalendarDays aria-hidden size={18} strokeWidth={1.75} /> Agenda
            </button>
            <button role="tab" type="button" aria-selected={tab === "programados"} className={`tab-prog${tab === "programados" ? " on" : ""}`} onClick={() => {
                setTab("programados");
                setFiltro("programados");
              }}>
              <Check aria-hidden size={18} strokeWidth={2.25} /> Programados <span className="pill tnum" aria-label={`${nProgramados} programados`}>{nProgramados}</span>
            </button>
          </div>


          {tab === "agenda" ? (
            <>
              {desktop ? (
                <MobileCalendar day={day} today={now} onDay={setDay} itemsOn={programmedOn} vista={vista} onVista={setVista} />
              ) : (
                <>
                  <MobileCalendar day={day} today={now} onDay={setDay} itemsOn={programmedOn} vista={vista} onVista={setVista} />
                  {vista === "dia" ? null : (
                    <label className="toggle-row">
                      <input type="checkbox" checked={listaDia} onChange={(e) => setListaDia(e.target.checked)} />
                      <span>Mostrar lista do dia</span>
                    </label>
                  )}
                </>
              )}
              {desktop || listaDia || vista === "dia" ? dayList : null}
            </>
          ) : (
            <>
              <div className="toolbar">
                {buscaOpen ? (
                  <div className="search">
                    <Search aria-hidden size={18} strokeWidth={1.75} />
                    <label className="search-field">
                      <span className="sr">Buscar produto</span>
                      <input
                        type="search"
                        placeholder="Buscar produto"
                        value={busca}
                        autoFocus
                        autoComplete="off"
                        onChange={(e) => setBusca(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            setBusca("");
                            setBuscaOpen(false);
                          }
                        }}
                        onBlur={() => {
                          if (!busca.trim()) setBuscaOpen(false);
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      className="search-close"
                      aria-label="Fechar busca"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setBusca("");
                        setBuscaOpen(false);
                      }}
                    >
                      <X aria-hidden size={18} strokeWidth={1.75} />
                    </button>
                  </div>
                ) : (
                  <button type="button" className="btn ico search-open" aria-label="Buscar produto" onClick={() => setBuscaOpen(true)}>
                    <Search aria-hidden size={18} strokeWidth={1.75} />
                  </button>
                )}
                  <div className="seg" role="group" aria-label="Filtrar por formato">
                    {(["tudo", "post", "story"] as const).map((f) => (
                      <button key={f} type="button" aria-pressed={filtro === f} onClick={() => setFiltro(f)}>
                        {f === "tudo" ? "Tudo" : f === "post" ? "Post" : "Story"}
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
                        <button type="button" className="ico" aria-label="Menos colunas" disabled={cols <= 1} onClick={() => setCols((c) => Math.max(1, c - 1))}>
                          <Minus aria-hidden size={18} strokeWidth={1.75} />
                        </button>
                        <button type="button" className="ico" aria-label="Mais colunas" disabled={cols >= 6} onClick={() => setCols((c) => Math.min(6, c + 1))}>
                          <Plus aria-hidden size={18} strokeWidth={1.75} />
                        </button>
                      </>
                    ) : null}
                  </div>
              </div>
              <p className="muted small tnum" aria-live="polite">
                {pecasItems.length} {pecasItems.length === 1 ? "peça" : "peças"}
              </p>
              {pecasItems.length === 0 ? (
                <div className="empty"><p>Nenhum produto encontrado.</p></div>
              ) : (["post", "story"] as const).map((kind) => {
                const items = Array.from(byFormat[kind].values()).flat();
                if (items.length === 0) return null;
                const Card = layout === "grade" ? GridTile : PostCard;

                return (
                  <section key={kind} className="col-main" aria-labelledby={`pecas-${kind}`}>
                    <h2 id={`pecas-${kind}`} className="day-title">{kind === "post" ? "Posts" : "Stories"}</h2>
                    <ul className={layout === "grade" ? "grid" : "cards"} style={layout === "grade" ? { ["--cols" as string]: cols } : undefined}>
                      {items.map((piece) => (
                        <li key={piece.id}>
                          <Card
                            piece={piece}
                            captionIndex={assignedCaption(piece)}
                            slot={map[piece.id]}
                            now={now}
                            active={selected?.id === piece.id && desktop}
                            onOpen={() => open(piece.id)}
                            onCopy={copy}
                          />
                        </li>
                      ))}
                    </ul>
                  </section>
                );
              })}
            </>
          )}
        </section>

        {desktop && editor ? <aside className="col-detail" aria-label="Detalhes da peça">{editor}</aside> : null}
      </div>

      {!desktop && sheetOpen && selected ? <Sheet onClose={closeSheet}>{editor}</Sheet> : null}

      <div className={`toast${toast ? " on" : ""}${toast?.error ? " erro" : ""}`} role="status" aria-live="polite">
        {toast?.text}
      </div>
    </div>
  );
}

/* ====================================================================== */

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

function FormatChip({ piece }: { piece: Piece }) {
  return <span className={`chip chip-format chip-${piece.format}`}>{FORMAT_LABEL[piece.format]}</span>;
}

function PostCard({
  piece, captionIndex, slot, active, onOpen, onCopy,
}: {
  piece: Piece;
  captionIndex: number;
  slot: Slot | undefined;
  now: Date;
  active?: boolean;
  onOpen: () => void;
  onCopy: (text: string, done: string, selectId?: string, failText?: string) => Promise<boolean>;
}) {
  const { product, total } = captionOf(piece, slot);
  const status = statusOf(slot);
  const when = slot?.programmed && slot.at ? format(parseAt(slot.at), "dd/MM · HH:mm") : "Sem data";
  const [fallback, setFallback] = useState<string | null>(null);

  return (
    <article className={`card${active ? " active" : ""}`}>
      <button type="button" className="card-main" onClick={onOpen} aria-label={`Abrir ${product.name}, ${FORMAT_LABEL[piece.format]}`}>
        <span className={`thumb thumb-${piece.format}`}>
          <DriveImg src={thumb(piece.image, 240)} alt="" loading="lazy" decoding="async" width={96} height={96} />
        </span>
        <span className="card-body">
          <span className="card-name">{product.name}</span>
          <span className="card-tags">
            <FormatChip piece={piece} />
            <StatusChip status={status} />
          </span>
          <span className="card-meta tnum">
            <span className="card-when">{when}</span>
          </span>
        </span>
      </button>
      <div className="card-actions">
        <button
          type="button"
          className="btn btn-sm"
          onClick={async () => {
            const url = cardUrl(piece, captionIndex, total);
            const ok = await onCopy(url, "Link do card copiado", undefined, "Não foi possível copiar sozinho. Copie o link no campo abaixo.");
            setFallback(ok ? null : url);
          }}
        >
          <Link2 aria-hidden size={16} strokeWidth={1.75} /> Copiar link do card
        </button>
        <button type="button" className="btn btn-sm" onClick={onOpen}>
          <Pencil aria-hidden size={16} strokeWidth={1.75} /> Editar
        </button>
        {fallback ? <LinkFallback url={fallback} onCopy={onCopy} /> : null}
      </div>
    </article>
  );
}

function GridTile({
  piece, captionIndex, slot, active, onOpen, onCopy,
}: {
  piece: Piece;
  captionIndex: number;
  slot: Slot | undefined;
  now: Date;
  active?: boolean;
  onOpen: () => void;
  onCopy: (text: string, done: string, selectId?: string, failText?: string) => Promise<boolean>;
}) {
  const product = productOf(piece);
  const status = statusOf(slot);
  const [fallback, setFallback] = useState<string | null>(null);
  return (
    <div className={`tile${active ? " active" : ""}`}>
      <button type="button" className="tile-main" onClick={onOpen} aria-label={`Abrir ${product.name}, ${FORMAT_LABEL[piece.format]}${status === "programado" ? ", Programado" : ""}`}>
        <span className={`tile-img tile-${piece.format}`}>
          <DriveImg src={thumb(piece.image, 480)} alt="" loading="lazy" decoding="async" />
        </span>
        <span className="tile-name">{product.name}</span>
        <span className="tile-meta">
          <FormatChip piece={piece} />
          {status === "programado" ? (
            <span className="chip chip-programado tile-chip" title="Programado">
              <Check aria-hidden size={12} strokeWidth={2.5} />
              <span className="tile-chip-text">Programado</span>
            </span>
          ) : null}
        </span>
      </button>
      <div className="tile-actions">
        <button
          type="button"
          className="btn btn-sm"
          aria-label="Copiar link do card"
          onClick={async () => {
            const url = cardUrl(piece, captionIndex, productOf(piece).captions.length);
            const ok = await onCopy(url, "Link do card copiado", undefined, "Não foi possível copiar sozinho. Copie o link no campo abaixo.");
            setFallback(ok ? null : url);
          }}
        >
          <Link2 aria-hidden size={16} strokeWidth={1.75} /> <span className="tile-act-text">Copiar link do card</span>
        </button>
        <button type="button" className="btn btn-sm" aria-label="Editar" onClick={onOpen}>
          <Pencil aria-hidden size={16} strokeWidth={1.75} /> <span className="tile-act-text">Editar</span>
        </button>
      </div>
      {fallback ? <LinkFallback url={fallback} onCopy={onCopy} /> : null}
    </div>
  );
}

/* ---------- calendário ---------- */

/** Calendário do celular: mês, semana ou dia, com as miniaturas das peças programadas. */
function MobileCalendar({
  day, today, onDay, itemsOn, vista, onVista,
}: { day: Date; today: Date; onDay: (d: Date) => void; itemsOn: (d: Date) => Piece[]; vista: Vista; onVista: (v: Vista) => void }) {
  const weekdays = ["seg", "ter", "qua", "qui", "sex", "sáb", "dom"];
  let days: Date[] = [];
  if (vista === "mes") {
    const start = startOfWeek(startOfMonth(day), { weekStartsOn: 1 });
    const end = endOfWeek(endOfMonth(day), { weekStartsOn: 1 });
    for (let d = start; d <= end; d = addDays(d, 1)) days.push(d);
  } else if (vista === "semana") {
    const start = startOfWeek(day, { weekStartsOn: 1 });
    days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  }
  const step = (dir: -1 | 1) =>
    onDay(vista === "mes" ? startOfMonth(addMonths(day, dir)) : addDays(day, vista === "semana" ? 7 * dir : dir));
  const prevLabel = vista === "mes" ? "Mês anterior" : vista === "semana" ? "Semana anterior" : "Dia anterior";
  const nextLabel = vista === "mes" ? "Próximo mês" : vista === "semana" ? "Próxima semana" : "Próximo dia";
  const title =
    vista === "dia" ? cap(format(day, "EEE, d 'de' MMM", { locale: ptBR })) : cap(format(day, "MMMM yyyy", { locale: ptBR }));
  const thumbs = (items: Piece[]) =>
    items.map((p) => (
      <span key={p.id} className={`mcal-thumb tile-img tile-${p.format}`}>
        <DriveImg src={thumb(p.image, 120)} alt="" loading="lazy" decoding="async" />
      </span>
    ));

  return (
    <div className="month mcal">
      <div className="week-head">
        <button type="button" className="btn ico" aria-label={prevLabel} onClick={() => step(-1)}>
          <ChevronLeft aria-hidden size={20} strokeWidth={1.75} />
        </button>
        <p className="week-title">{title}</p>
        <button type="button" className="btn btn-sm" onClick={() => onDay(new Date())} disabled={isSameDay(day, today)}>Hoje</button>
        <button type="button" className="btn ico" aria-label={nextLabel} onClick={() => step(1)}>
          <ChevronRight aria-hidden size={20} strokeWidth={1.75} />
        </button>
      </div>
      <div className="seg mcal-vista" role="group" aria-label="Visualização do calendário">
        {(["mes", "semana", "dia"] as const).map((v) => (
          <button key={v} type="button" aria-pressed={vista === v} onClick={() => onVista(v)}>
            {v === "mes" ? "Mês" : v === "semana" ? "Semana" : "Dia"}
          </button>
        ))}
      </div>
      {vista === "dia" ? null : (
        <div className={`month-grid mcal-grid${vista === "semana" ? " mcal-week" : ""}`} role="group" aria-label="Dias">
          {weekdays.map((w) => (
            <span key={w} className="month-wd" aria-hidden>{w}</span>
          ))}
          {days.map((d) => {
            const items = itemsOn(d);
            const n = items.length;
            const sel = isSameDay(d, day);
            return (
              <button
                key={dayKey(d)}
                type="button"
                className={`mcal-day tnum${sel ? " sel" : ""}${isSameDay(d, today) ? " today" : ""}${vista === "mes" && !isSameMonth(d, day) ? " out" : ""}`}
                aria-current={sel ? "date" : undefined}
                aria-label={`${format(d, "d 'de' MMMM", { locale: ptBR })}${n ? `, ${n} ${n === 1 ? "postagem" : "postagens"}` : ""}. Ver as peças do dia`}
                onClick={() => {
                  onDay(d);
                  onVista("dia");
                }}
              >
                <span className="mcal-num">{format(d, "d")}</span>
                {n ? <span className="mcal-thumbs">{thumbs(items)}</span> : null}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ---------- detalhe / edição ---------- */

function Editor({
  piece, captionIndex, captionChoices, slot, suggestedAt, onMark, onCustom, onAt, onToggle, onCopy, onClose, onDelete, deleting,
}: {
  piece: Piece;
  captionIndex: number;
  captionChoices: number[];
  slot: Slot | undefined;
  now: Date;
  suggestedAt: string;
  onMark: (c: number) => void;
  onCustom: (index: number, text: string, original: string) => void;
  onAt: (at: string) => void;
  onToggle: (at: string) => void;
  onCopy: (text: string, done: string, selectId?: string, failText?: string) => Promise<boolean>;
  onClose?: () => void;
  onDelete: () => Promise<void>;
  deleting: boolean;
}) {
  const [view, setView] = useState<number | null>(null);
  const shownIndex = view != null && captionChoices.includes(view) ? view : captionIndex;
  const shown = captionOf(piece, { at: null, programmed: false, ...slot, caption: shownIndex });
  const { product } = shown;
  const keeper = useScrollKeeper<HTMLDivElement>();
  useLayoutEffect(() => keeper.restore(), [view, captionIndex, keeper]);
  const [fallback, setFallback] = useState<string | null>(null);
  const status = statusOf(slot);
  const programmed = status === "programado";
  const story = piece.format === "story";
  const value = slot?.at || suggestedAt;
  const date = value.slice(0, 10);
  const time = value.slice(11, 16);
  const closeRef = useRef<HTMLButtonElement>(null);
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const hasClose = Boolean(onClose);
  useEffect(() => {
    // Foca o botão Fechar só quando a folha abre, não a cada atualização.
    if (hasClose) closeRef.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="editor" ref={keeper.root}>
      <div className="editor-head">
        <div>
          <h2 className="editor-title">{product.name}</h2>
          <p className="editor-sub">
            <FormatChip piece={piece} />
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
          <h3 id="adesivo" className="block-title">Adesivo de link do story</h3>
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
        <section className="block" aria-label="Legenda">
          <CaptionBlock
            index={Math.max(0, captionChoices.indexOf(shown.index))}
            number={shown.index + 1}
            total={captionChoices.length}
            text={shown.text}
            selected={captionChoices.indexOf(captionIndex)}
            onHold={keeper.hold}
            onView={(index) => setView(captionChoices[index])}
            onMark={captionChoices.length > 1 ? () => onMark(shown.index) : undefined}
            onSave={(t) => onCustom(shown.index, t, shown.original)}
            onCopy={() => onCopy(shown.text, "Legenda copiada", "caption-text")}
          />
        </section>
      )}

      <section className="block" aria-label="Quando postar">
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
        <div className="btn-row when-actions">
          <button type="button" className="btn btn-toggle" aria-pressed={programmed} onClick={() => onToggle(value)}>
            {programmed ? <Check aria-hidden size={18} strokeWidth={2.25} /> : null} {programmed ? "Programado" : "Programar"}
          </button>
          <button
            type="button"
            className="btn"
            onClick={async () => {
              const url = cardUrl(piece, captionIndex, shown.total);
              const ok = await onCopy(url, "Link do card copiado", undefined, "Não foi possível copiar sozinho. Copie o link no campo abaixo.");
              setFallback(ok ? null : url);
            }}
          >
            <Link2 aria-hidden size={18} strokeWidth={1.75} /> Copiar link do card
          </button>
        </div>
        {fallback ? <LinkFallback url={fallback} onCopy={onCopy} /> : null}
      </section>
      <div className="btn-row">
        <button type="button" className="btn" style={{ color: "var(--danger)" }} onClick={() => deleteDialog.current?.showModal()}>
          <Trash2 aria-hidden size={18} strokeWidth={1.75} /> Excluir
        </button>
      </div>
      <dialog
        ref={deleteDialog}
        aria-labelledby="delete-piece-title"
        aria-describedby="delete-piece-text"
        onCancel={(event) => { if (deleting) event.preventDefault(); }}
        style={{ width: "min(420px, calc(100% - 32px))", padding: 0, border: 0, borderRadius: "var(--r)", color: "var(--fg)" }}
      >
        <div className="block">
          <h3 id="delete-piece-title">Excluir esta peça?</h3>
          <p id="delete-piece-text">{FORMAT_LABEL[piece.format]} de {product.name} será removido do app.</p>
          <div className="btn-row">
            <button type="button" className="btn" disabled={deleting} onClick={() => deleteDialog.current?.close()}>Cancelar</button>
            <button type="button" className="btn" style={{ color: "var(--danger)" }} disabled={deleting} onClick={() => void onDelete()}>
              {deleting ? "Excluindo..." : "Confirmar exclusão"}
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}

/**
 * Mantém a rolagem parada ao trocar a legenda: guarda a posição antes do toque, trava a altura
 * e devolve a posição depois da troca (folha do celular, coluna do computador e página).
 */
function useScrollKeeper<T extends HTMLElement>() {
  const root = useRef<T>(null);
  const saved = useRef<{ el: HTMLElement | null; top: number; y: number } | null>(null);
  /** soft: só guarda se ainda não houver posição guardada pelo toque. */
  const hold = useCallback((soft = false) => {
    if (soft && saved.current) return;
    const r = root.current;
    const el = r?.closest<HTMLElement>(".sheet, .col-detail") ?? null;
    if (r) r.style.minHeight = `${r.offsetHeight}px`;
    saved.current = { el, top: el?.scrollTop ?? 0, y: window.scrollY };
  }, []);
  const restore = useCallback(() => {
    const k = saved.current;
    if (!k) return;
    const apply = () => {
      if (k.el && k.el.scrollTop !== k.top) k.el.scrollTop = k.top;
      if (window.scrollY !== k.y) window.scrollTo(0, k.y);
    };
    apply();
    requestAnimationFrame(apply);
    window.setTimeout(apply, 80);
    window.setTimeout(() => {
      apply();
      if (saved.current === k) saved.current = null;
    }, 400);
  }, []);
  return useMemo(() => ({ root, hold, restore }), [hold, restore]);
}

/** Linha: setas, "Legenda N" e marcar; abaixo o texto e os ícones de copiar e editar. */
function CaptionBlock({
  index, number, total, text, selected, onHold, onView, onMark, onSave, onCopy,
}: {
  index: number;
  number: number;
  total: number;
  text: string;
  selected: number | null;
  onHold: (soft?: boolean) => void;
  onView: (c: number) => void;
  onMark?: () => void;
  onSave?: (text: string) => void;
  onCopy: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const go = (c: number) => {
    onHold(true);
    setEditing(false);
    onView(c);
  };
  const isMarked = index === selected;
  return (
    <>
      <div className="cap-bar">
        {total > 1 ? (
          <button type="button" className="btn ico" aria-label="Legenda anterior" onPointerDown={() => onHold()} onClick={() => go((index - 1 + total) % total)}>
            <ChevronLeft aria-hidden size={18} strokeWidth={1.75} />
          </button>
        ) : null}
        <span className="cap-label tnum" aria-live="polite">Legenda {number}</span>
        {total > 1 ? (
          <button type="button" className="btn ico" aria-label="Próxima legenda" onPointerDown={() => onHold()} onClick={() => go((index + 1) % total)}>
            <ChevronRight aria-hidden size={18} strokeWidth={1.75} />
          </button>
        ) : null}
        {onMark ? (
          <button
            type="button"
            className={`btn btn-sm cap-mark${isMarked ? " on" : ""}`}
            aria-pressed={isMarked}
            aria-label={isMarked ? "Legenda selecionada" : "Selecionar legenda"}
            disabled={isMarked}
            onPointerDown={() => onHold()}
            onClick={() => {
              onHold(true);
              onMark();
            }}
          >
            {isMarked ? <Check aria-hidden size={18} strokeWidth={2.5} /> : <Circle aria-hidden size={18} strokeWidth={1.75} />}
            {isMarked ? "Selecionada" : "Selecionar"}
          </button>
        ) : isMarked ? (
          <span className="cap-marked">
            <Check aria-hidden size={18} strokeWidth={2.5} /> Selecionada
          </span>
        ) : null}
      </div>
      {editing && onSave ? (
        <div className="caption-edit">
          <textarea aria-label="Editar legenda" value={draft} onChange={(e) => setDraft(e.target.value)} rows={10} />
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                onSave(draft);
                setEditing(false);
              }}
            >
              <Check aria-hidden size={18} strokeWidth={2.25} /> Salvar
            </button>
            <button type="button" className="btn" onClick={() => setEditing(false)}>Cancelar</button>
          </div>
        </div>
      ) : (
        <p className="caption" id="caption-text">{text}</p>
      )}
      <div className="cap-icons">
        <button type="button" className="btn" onClick={onCopy}>
          <Copy aria-hidden size={18} strokeWidth={1.75} /> Copiar legenda
        </button>
        {onSave && !editing ? (
          <button
            type="button"
            className="btn ico"
            aria-label="Editar legenda"
            onClick={() => {
              setDraft(text);
              setEditing(true);
            }}
          >
            <Pencil aria-hidden size={18} strokeWidth={1.75} />
          </button>
        ) : null}
      </div>
    </>
  );
}

function Sheet({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const prevFocus = document.activeElement as HTMLElement | null;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (ref.current?.querySelector("dialog[open]")) return;
      if (e.key === "Escape") closeRef.current();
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
      prevFocus?.focus?.({ preventScroll: true });
    };
  }, []);
  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-label="Detalhes da peça" ref={ref}>
      {children}
    </div>
  );
}

function SoloCard({
  piece, captionIndex, slot, legendaParam, onCopy, toast,
}: {
  piece: Piece;
  captionIndex: number;
  slot: Slot | undefined;
  legendaParam: string | null;
  onCopy: (text: string, done: string, selectId?: string, failText?: string) => Promise<boolean>;
  toast: { text: string; error?: boolean } | null;
}) {
  const nAll = productOf(piece).captions.length;
  const param = Number(legendaParam);
  const valid = Number.isInteger(param) && param >= 1 && param <= nAll;
  const selected = valid ? param - 1 : captionIndex;
  const shown = captionOf(piece, { at: null, programmed: false, ...slot, caption: selected });
  const { product } = shown;
  const story = piece.format === "story";

  return (
    <main className="solo">
      <img src="/marca.png" alt="Iron Supply" className="brand" width={113} height={40} />
      <div className={`preview${story ? " preview-story" : ""}`}>
        <DriveImg src={thumb(piece.image, 960)} alt={`${product.name}, ${FORMAT_LABEL[piece.format]}`} />
      </div>
      <h1 className="editor-title">{product.name}</h1>
      <p className="editor-sub solo-tag"><FormatChip piece={piece} /></p>
      {slot?.programmed && slot.at ? (
        <p className="solo-when tnum">
          <span>Data: <strong>{format(parseAt(slot.at), "dd/MM/yyyy")}</strong></span>
          <span>Horário: <strong>{format(parseAt(slot.at), "HH:mm")}</strong></span>
        </p>
      ) : (
        <p className="solo-when">Sem data programada</p>
      )}
      <div className="btn-row solo-actions">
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
        ) : null}
        <a className="btn" href={driveView(piece.image)} target="_blank" rel="noopener noreferrer">
          <ExternalLink aria-hidden size={18} strokeWidth={1.75} /> Abrir no Drive
        </a>
      </div>
      {story ? (
        <div className="block">
          <p className="block-title">Adesivo de link do story</p>
          <p className="break">{STORY_LINK}</p>
          <p>{STORY_NAME}</p>
        </div>
      ) : (
        <div className="block">
          <div className="cap-bar solo-cap">
            <span className="cap-label tnum">Legenda {shown.index + 1}</span>
            <button type="button" className="btn" onClick={() => onCopy(shown.text, "Legenda copiada", "caption-text")}>
              <Copy aria-hidden size={18} strokeWidth={1.75} /> Copiar legenda
            </button>
          </div>
          <p className="caption" id="caption-text">{shown.text}</p>
        </div>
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
