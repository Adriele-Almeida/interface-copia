"""Teste de ponta a ponta. Gravações no Supabase são interceptadas (nada é gravado de verdade)."""
import json, sys
from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:4173"
SHOTS = "/workspace/iron-supply-nova/screens"
LIVE = len(sys.argv) > 2 and sys.argv[2] == "live"
results, failures = [], []

def check(name, cond, extra=""):
    (results if cond else failures).append(f"{'OK ' if cond else 'FALHA'} {name} {extra}")

def setup(ctx):
    writes = []
    def handle(route, request):
        if request.method != "GET":
            writes.append({"url": request.url.split("/rest/v1/")[-1], "body": json.loads(request.post_data or "null")})
            route.fulfill(status=201, body="")
        else:
            route.continue_()
    ctx.route("**/rest/v1/**", handle)
    return writes

def watch(page, errors):
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(str(e)))

with sync_playwright() as p:
    browser = p.chromium.launch()

    # ---------------- computador ----------------
    ctx = browser.new_context(viewport={"width": 1440, "height": 900}, locale="pt-BR", timezone_id="America/Sao_Paulo",
                              permissions=["clipboard-read", "clipboard-write"])
    writes = setup(ctx)
    page = ctx.new_page(); errors = []; watch(page, errors)
    page.goto(BASE, wait_until="networkidle")
    page.wait_for_selector(".sync-salvo", timeout=15000)
    check("carrega e sincroniza (Salvo)", True)
    check("abrir o app não grava nada no banco", len(writes) == 0, f"gravações={len(writes)}")
    check("calendário mensal no computador", page.locator(".month-grid").count() == 1)
    page.wait_for_timeout(1500)
    page.screenshot(path=f"{SHOTS}/desktop-agenda.png")
    # navega até 30/10 (dia com peças agendadas no banco)
    page.get_by_role("button", name="Mês anterior").click()
    page.get_by_role("button", name="30 de outubro", exact=False).first.click()
    n = page.locator(".cards .card").count()
    check("dia 30/10 mostra as peças agendadas", n >= 1, f"cards={n}")
    page.wait_for_timeout(1200)
    page.screenshot(path=f"{SHOTS}/desktop-dia-com-postagens.png")
    imgs = page.evaluate("[...document.querySelectorAll('main img, .layout img')].filter(i=>i.src.includes('google')).map(i=>i.complete && i.naturalWidth>0)")
    check("imagens do Drive carregam", imgs and all(imgs), f"{sum(imgs)}/{len(imgs)}")
    # Fila
    page.get_by_role("tab", name="Fila").click()
    check("fila lista as 29 peças", page.locator(".cards .card").count() == 29)
    page.get_by_placeholder("Buscar produto").fill("tiger eyes")
    check("busca filtra", page.locator(".cards .card").count() == 4, f"={page.locator('.cards .card').count()}")
    page.get_by_placeholder("Buscar produto").fill("")
    page.get_by_role("button", name="Story (história)", exact=True).click()
    check("filtro story", page.locator(".cards .card").count() == 9)
    page.get_by_role("button", name="Tudo", exact=True).click()
    # copiar legenda do primeiro post
    post = page.locator(".card", has=page.get_by_role("button", name="Copiar legenda")).first
    post.get_by_role("button", name="Copiar legenda").click()
    clip = page.evaluate("navigator.clipboard.readText()")
    check("copiar legenda vai para a área de transferência", len(clip) > 50, clip[:40].replace("\n", " "))
    check("aviso de cópia aparece", page.locator(".toast.on").count() == 1)
    # abre detalhe de um rascunho
    draft = page.locator(".card", has=page.locator(".chip-rascunho")).filter(has=page.get_by_role("button", name="Copiar legenda")).first
    name = draft.locator(".card-name").inner_text()
    draft.get_by_role("button", name="Editar").click()
    det = page.locator(".col-detail")
    check("detalhe abre à direita", det.locator(".editor-title").inner_text() == name, name)
    before = det.locator("#caption-text").inner_text()
    nx = det.get_by_role("button", name="Próxima legenda")
    if nx.count():
        nx.click()
        check("trocar legenda", det.locator("#caption-text").inner_text() != before)
        check("trocar legenda grava índice e última legenda", any("ultima_legenda" in w["url"] for w in writes))
    w0 = len(writes)
    det.locator("input[type=date]").fill("2026-12-24")
    det.locator("input[type=time]").fill("18:30")
    det.get_by_role("button", name="Agendar para 24/12 às 18:30").click()
    last = [w for w in writes[w0:] if w["url"].startswith("programacao")][-1]["body"]
    check("agendar grava só a peça certa", isinstance(last, dict) and last["programmed"] is True and last["scheduled_at"] == "2026-12-24T18:30", json.dumps(last)[:120])
    check("status vira Agendado", det.locator(".chip-agendado").count() == 1)
    page.wait_for_timeout(800)
    page.screenshot(path=f"{SHOTS}/desktop-detalhe-agendado.png")
    det.get_by_role("button", name="Voltar para rascunho").click()
    check("voltar para rascunho", det.locator(".chip-rascunho").count() == 1)
    w1 = len(writes)
    page.locator(".col-main").get_by_role("tab", name="Fila").click()
    page.locator(".cards .card").nth(1).get_by_role("button", name="Subir", exact=False).click()
    fw = [w for w in writes[w1:] if w["url"].startswith("fila")]
    check("subir na fila grava a ordem", len(fw) == 1 and len(fw[0]["body"]) == 29)
    check("grava a ordem sem mexer no campo released", all("released" in r for r in fw[0]["body"]) if fw else False)
    page.get_by_role("button", name="Grade", exact=True).click()
    check("modo grade", page.locator(".grid .tile").count() == 29)
    page.get_by_role("button", name="Menos colunas").click()
    page.wait_for_timeout(1500)
    page.screenshot(path=f"{SHOTS}/desktop-fila-grade.png")
    page.get_by_role("button", name="Lista", exact=True).click()
    # botão principal
    page.get_by_role("button", name="Agendar próxima").click()
    check("Agendar próxima abre um rascunho", det.locator(".chip-rascunho").count() == 1)
    # teclado: foco visível no primeiro item
    page.goto(BASE); page.wait_for_selector(".sync-salvo"); page.keyboard.press("Tab")
    check("primeiro Tab foca 'Pular para o conteúdo'", page.evaluate("document.activeElement.className") == "skip")
    # card avulso
    p2 = ctx.new_page(); e2 = []; watch(p2, e2)
    p2.goto(f"{BASE}/?card=tiger-eyes-story", wait_until="networkidle")
    check("link do card abre a peça sozinha", p2.get_by_role("button", name="Copiar link").count() == 1)
    p2.wait_for_timeout(1000)
    p2.screenshot(path=f"{SHOTS}/desktop-card-avulso.png")
    errors += e2
    real = [e for e in errors if "Failed to load resource" not in e]
    check("sem erros no console (computador)", not real, " | ".join(real)[:300])
    if len(errors) != len(real): results.append(f"info: {len(errors)-len(real)} imagens do Drive não carregaram")
    if not LIVE:
        # sem conexão com o banco
        c3 = browser.new_context(viewport={"width": 1440, "height": 900})
        c3.route("**/rest/v1/**", lambda r, q: r.abort())
        p3 = c3.new_page(); p3.goto(BASE); p3.wait_for_selector(".sync-offline", timeout=10000)
        check("sem conexão mostra aviso e continua funcionando", p3.locator(".sync-offline .sync-text").inner_text().startswith("Sem conexão"))
        c3.close()
    ctx.close()

    # ---------------- celulares ----------------
    for dev, slug in (("iPhone 13", "iphone"), ("Pixel 7", "pixel")):
        d = p.devices[dev]
        c = browser.new_context(**d, locale="pt-BR", timezone_id="America/Sao_Paulo")
        writes = setup(c)
        pg = c.new_page(); errs = []; watch(pg, errs)
        pg.goto(BASE, wait_until="networkidle")
        pg.wait_for_selector(".sync-salvo", timeout=15000)
        pg.wait_for_timeout(1500)
        ow = pg.evaluate("document.documentElement.scrollWidth - window.innerWidth")
        check(f"{dev}: sem rolagem lateral", ow <= 0, f"excesso={ow}px")
        check(f"{dev}: faixa da semana", pg.locator(".strip .strip-day").count() == 21)
        pg.screenshot(path=f"{SHOTS}/{slug}-agenda.png")
        small = pg.evaluate("""() => [...document.querySelectorAll('button, a[href], input')].filter(e => {
            const r = e.getBoundingClientRect(); if (!r.width || getComputedStyle(e).visibility==='hidden') return false;
            if (e.classList.contains('skip')) return false; return r.height < 44 || r.width < 44; }).map(e => (e.getAttribute('aria-label')||e.textContent||e.tagName).trim().slice(0,30)+':'+Math.round(e.getBoundingClientRect().width)+'x'+Math.round(e.getBoundingClientRect().height))""")
        check(f"{dev}: alvos de toque >= 44px", not small, str(small[:6]))
        pg.get_by_role("button", name="Mês anterior").count()
        pg.get_by_role("button", name="Semana anterior").click()
        pg.locator(".strip-day", has_text="30").first.click()
        cards = pg.locator(".cards .card").count()
        check(f"{dev}: tocar no dia 30/10 mostra postagens", cards >= 1, f"cards={cards}")
        pg.wait_for_timeout(1500); pg.screenshot(path=f"{SHOTS}/{slug}-dia-com-postagens.png")
        pg.get_by_role("tab", name="Fila").click()
        pg.wait_for_timeout(1200)
        ow = pg.evaluate("document.documentElement.scrollWidth - window.innerWidth")
        check(f"{dev}: fila sem rolagem lateral", ow <= 0, f"excesso={ow}px")
        pg.screenshot(path=f"{SHOTS}/{slug}-fila.png")
        pg.locator(".card").filter(has=pg.get_by_role("button", name="Copiar legenda")).first.get_by_role("button", name="Editar").click()
        check(f"{dev}: detalhe abre em tela cheia", pg.get_by_role("dialog").count() == 1)
        check(f"{dev}: foco vai para Fechar", pg.evaluate("document.activeElement.getAttribute('aria-label')") == "Fechar")
        pg.wait_for_timeout(1200)
        ow = pg.evaluate("document.querySelector('.sheet').scrollWidth - window.innerWidth")
        check(f"{dev}: detalhe cabe na tela", ow <= 0, f"excesso={ow}px")
        pg.screenshot(path=f"{SHOTS}/{slug}-detalhe.png")
        pg.screenshot(path=f"{SHOTS}/{slug}-detalhe-inteiro.png", full_page=False)
        pg.get_by_role("button", name="Fechar").click()
        check(f"{dev}: fechar volta para a lista", pg.get_by_role("dialog").count() == 0)
        real = [e for e in errs if "Failed to load resource" not in e]
        check(f"{dev}: sem erros no console", not real, " | ".join(real)[:300])
        c.close()
    browser.close()

print("\n".join(results + failures))
print(f"\n{len(results)} ok, {len(failures)} falhas")
sys.exit(1 if failures else 0)
