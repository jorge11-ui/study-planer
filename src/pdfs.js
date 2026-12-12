/* Galeria de PDFs.
   - Metadados em JSON: localStorage + espelho no vault (Diario/pdfs.json).
   - Os bytes dos PDFs ficam em IndexedDB, porque o vault só escreve texto
     e assim o botão funciona mesmo sem a pasta ligada. */

window.Pdfs = (() => {
    const CHAVE = 'study-journal-pdfs';
    const FICHEIRO_VAULT = 'pdfs.json';
    // Base separada da do vault (que já existe na versão 1 com outras stores).
    const BASE_IDB = 'study-journal-pdfs';
    const LOJA_IDB = 'ficheiros';

    const TEXTOS = {
        documentos: '{total} documentos',
        aMostrar: 'A mostrar {shown} de {total}',
        nenhum: 'Nenhum PDF corresponde a “{termo}”.',
        todos: 'Todos',
        semCategoria: 'Sem categoria',
        ver: 'Visualizar',
        baixar: 'Descarregar',
        remover: 'Remover',
        link: 'Link',
        semData: 'Sem data',
        dentroDe: 'aponta para {titulo}',
    };

    let docs = [];
    let filtroActivo = 'todos';
    let termos = '';
    let urls = new Map();
    let docAberto = null;
    const pdfJsCache = new Map(); // docId -> Promise<PDFDocumentProxy|null>
    const pdfPreviewState = new WeakMap(); // container -> state
    const openPdfs = new Map();
    let activePdfId = null;
    let workspaceLayout = 'side';
    let workspaceResizeObserver = null;
    const pdfPickerSelected = new Set();
    const externalBlobUrls = new Map();
    let pdfOpenChoiceId = null;

    function origemPdfRenderizavel(doc) {
        if (!doc) return null;
        if (doc.tipo === 'ficheiro') return doc;
        if (doc.tipo === 'link' && doc.alvo) {
            const alvo = porId(doc.alvo);
            return alvo && alvo.tipo === 'ficheiro' ? alvo : null;
        }
        if (doc.tipo === 'link' && doc.url) return doc;
        return null;
    }

    async function obterPdfJsDoc(doc) {
        if (!window.pdfjsLib) return null;
        const origem = origemPdfRenderizavel(doc);
        if (!origem) return null;
        if (pdfJsCache.has(doc.id)) return pdfJsCache.get(doc.id);

        const promessa = (async () => {
            try {
                const url = await urlDe(origem);
                if (!url) return null;
                const tarefa = window.pdfjsLib.getDocument({ url });
                return await tarefa.promise;
            } catch {
                return null;
            }
        })();

        pdfJsCache.set(doc.id, promessa);
        return promessa;
    }

    function criarIconePreview(doc) {
        const wrap = document.createDocumentFragment();
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'icon pdf-card-icon');
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', doc.tipo === 'link' ? '#i-external' : '#i-file-text');
        svg.append(use);
        wrap.append(svg);
        const formato = document.createElement('span');
        formato.className = 'pdf-card-format';
        formato.textContent = doc.tipo === 'link' ? TEXTOS.link : 'PDF';
        wrap.append(formato);
        return wrap;
    }

    async function renderizarPaginaPdf(pdf, num, container, state) {
        if (!state || state.cancelado || state.rendered.has(num)) return;
        state.rendered.add(num);
        try {
            const page = await pdf.getPage(num);
            if (state.cancelado) return;
            const base = page.getViewport({ scale: 1 });
            const host = container.parentElement || container;
            const largura = Math.max(120, container.clientWidth || host.clientWidth || 240);
            const escala = largura / base.width;
            const viewport = page.getViewport({ scale: escala * (window.devicePixelRatio || 1) });
            const canvas = document.createElement('canvas');
            canvas.className = 'pdf-page-img';
            canvas.width = Math.floor(viewport.width);
            canvas.height = Math.floor(viewport.height);
            canvas.style.width = '100%';
            canvas.style.height = 'auto';
            canvas.dataset.page = String(num);
            const ctx = canvas.getContext('2d');
            await page.render({ canvasContext: ctx, viewport }).promise;
            if (state.cancelado) return;

            let inserido = false;
            for (const filho of container.children) {
                const p = Number(filho.dataset && filho.dataset.page);
                if (p && p > num) {
                    container.insertBefore(canvas, filho);
                    inserido = true;
                    break;
                }
            }
            if (!inserido) container.append(canvas);
        } catch {
            state.rendered.delete(num);
        }
    }

    async function garantirPaginasPdf(container, pdf, state, ate) {
        const limite = Math.min(ate, pdf.numPages);
        for (let n = 1; n <= limite; n += 1) {
            if (state.cancelado) return;
            await renderizarPaginaPdf(pdf, n, container, state);
        }
        state.next = Math.max(state.next, limite + 1);
    }

    async function iniciarPreviewPdf(doc, previa) {
        const container = document.createElement('div');
        container.className = 'pdf-card-pages';
        const status = document.createElement('div');
        status.className = 'pdf-page-status';
        status.textContent = 'A carregar pré-visualização…';
        container.append(status);

        previa.classList.add('is-pages');
        previa.replaceChildren(container);
        const badge = document.createElement('span');
        badge.className = 'pdf-card-format';
        badge.textContent = doc.tipo === 'link' ? TEXTOS.link : 'PDF';
        previa.append(badge);

        const state = { cancelado: false, rendered: new Set(), next: 1, total: 0, busy: false };
        pdfPreviewState.set(container, state);

        const pdf = await obterPdfJsDoc(doc);
        if (state.cancelado) return;
        if (!pdf) {
            previa.classList.remove('is-pages');
            previa.replaceChildren(criarIconePreview(doc));
            return;
        }

        state.total = pdf.numPages;
        status.remove();

        const carregarMais = async (extra = 1) => {
            if (state.busy || state.cancelado) return;
            state.busy = true;
            try {
                const alvo = Math.min(state.total, state.next + extra - 1);
                await garantirPaginasPdf(container, pdf, state, Math.max(alvo, state.next));
            } finally {
                state.busy = false;
            }
        };

        await carregarMais(1);

        container.addEventListener('scroll', () => {
            if (state.cancelado || state.busy || state.next > state.total) return;
            const pertoFim = container.scrollTop + container.clientHeight >= container.scrollHeight - 80;
            if (pertoFim) carregarMais(2);
        }, { passive: true });
    }

    function montarPreview(doc, previa) {
        const renderizavel = origemPdfRenderizavel(doc);
        if (!renderizavel || !window.pdfjsLib) {
            previa.replaceChildren(criarIconePreview(doc));
            return;
        }
        iniciarPreviewPdf(doc, previa).catch(() => {
            if (!previa.isConnected) return;
            previa.classList.remove('is-pages');
            previa.replaceChildren(criarIconePreview(doc));
        });
    }

    /* ── IndexedDB: os bytes dos PDFs ───────────────────── */

    let dbPromise = null;

    function abrirIdb() {
        if (dbPromise) return dbPromise;

        dbPromise = new Promise((resolve, reject) => {
            const pedido = indexedDB.open(BASE_IDB, 1);

            pedido.onupgradeneeded = () => {
                const db = pedido.result;
                if (!db.objectStoreNames.contains(LOJA_IDB)) db.createObjectStore(LOJA_IDB);
            };

            pedido.onsuccess = () => resolve(pedido.result);
            pedido.onerror = () => reject(pedido.error);
        });

        return dbPromise;
    }

    async function comLoja(modo, run) {
        const db = await abrirIdb();

        return new Promise((resolve, reject) => {
            const tx = db.transaction(LOJA_IDB, modo);
            const pedido = run(tx.objectStore(LOJA_IDB));
            tx.oncomplete = () => resolve(pedido ? pedido.result : undefined);
            tx.onerror = () => reject(tx.error);
        });
    }

    const guardarFicheiro = (id, blob) => comLoja('readwrite', (loja) => loja.put(blob, id));
    const lerFicheiro = (id) => comLoja('readonly', (loja) => loja.get(id));
    const apagarFicheiro = (id) => comLoja('readwrite', (loja) => loja.delete(id));

    /* ── Sync dos bytes via servidor ───────────────────────
       Metadados vão no vault (pdfs.json); os bytes vêm para
       /api/ficheiros para o outro aparelho os ir buscar. */

    const CHAVE_ENVIADOS = 'study-journal-pdfs-enviados';
    const FICHEIROS_MAX_BYTES = 30 * 1024 * 1024;

    const lerEnviados = () => {
        try {
            const v = JSON.parse(localStorage.getItem(CHAVE_ENVIADOS) || '[]');
            return new Set(Array.isArray(v) ? v : []);
        } catch {
            return new Set();
        }
    };

    const guardarEnviados = (set) => {
        try {
            localStorage.setItem(CHAVE_ENVIADOS, JSON.stringify([...set]));
        } catch { /* segue sem registar */ }
    };

    /* Apagados (tombstones de 30 dias): sem isto, a união da galeria no
       sync ressuscitava PDFs removidos vindos do outro aparelho. */
    const CHAVE_APAGADOS = 'study-journal-pdfs-apagados';
    const APAGADO_MS = 30 * 24 * 60 * 60 * 1000;

    function registarApagados(ids) {
        let lista = [];
        try {
            const v = JSON.parse(localStorage.getItem(CHAVE_APAGADOS) || '[]');
            if (Array.isArray(v)) lista = v.filter((e) => e && typeof e.id === 'string');
        } catch { lista = []; }
        const agora = Date.now();
        const vistos = new Set(lista.map((e) => e.id));
        ids.forEach((id) => {
            if (!vistos.has(id)) {
                lista.push({ id, ts: agora });
                vistos.add(id);
            }
        });
        lista = lista.filter((e) => agora - Number(e.ts || 0) < APAGADO_MS).slice(-200);
        try {
            localStorage.setItem(CHAVE_APAGADOS, JSON.stringify(lista));
        } catch { /* segue */ }
        if (typeof pushDebounced === 'function') pushDebounced();
    }

    const blobParaBase64 = (blob) => new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(String(fr.result || '').split(',')[1] || '');
        fr.onerror = () => rej(fr.error);
        fr.readAsDataURL(blob);
    });

    async function enviarFicheiro(doc, blob) {
        if (!blob || blob.size > FICHEIROS_MAX_BYTES) return false;
        try {
            const dados = await blobParaBase64(blob);
            if (!dados) return false;
            const resp = await fetch('/api/ficheiros', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(window.ContaSync?.requestHeaders?.() || {}) },
                body: JSON.stringify({
                    id: doc.id,
                    nome: doc.ficheiro || doc.titulo || 'ficheiro.pdf',
                    tipo: blob.type || 'application/pdf',
                    dados,
                }),
            });
            if (!resp.ok) return false;
            const r = await resp.json().catch(() => null);
            return !!(r && r.ok);
        } catch {
            return false;
        }
    }

    async function buscarFicheiroRemoto(doc) {
        try {
            if (window.FicheirosIndisponivel) return null;
            const resp = await fetch(`/api/ficheiros/${encodeURIComponent(doc.id)}`, { headers: window.ContaSync?.requestHeaders?.() || {} });
            if (resp.status === 503) { window.FicheirosIndisponivel = true; return null; }
            if (!resp.ok) {
                // 404 após wipe: esquecer o registo para o backfill voltar
                // a subir os bytes que ainda vivem neste browser.
                if (resp.status === 404) {
                    const enviados = lerEnviados();
                    if (enviados.delete(doc.id)) guardarEnviados(enviados);
                }
                return null;
            }
            const blob = await resp.blob();
            if (!blob || !blob.size) return null;
            await guardarFicheiro(doc.id, blob);
            const enviados = lerEnviados();
            enviados.add(doc.id);
            guardarEnviados(enviados);
            return blob;
        } catch {
            return null;
        }
    }

    async function apagarFicheiroRemoto(id) {
        try {
            await fetch(`/api/ficheiros/${encodeURIComponent(id)}`, { method: 'DELETE', headers: window.ContaSync?.requestHeaders?.() || {} });
        } catch { /* best-effort */ }
        const enviados = lerEnviados();
        if (enviados.delete(id)) guardarEnviados(enviados);
    }

    /* ── Metadados ──────────────────────────────────────── */

    function ler() {
        try {
            const bruto = localStorage.getItem(CHAVE);
            const dados = bruto === null ? [] : JSON.parse(bruto);
            return Array.isArray(dados) ? dados.filter((d) => d && d.id && d.titulo) : [];
        } catch {
            return [];
        }
    }

    function guardarLocais() {
        try {
            localStorage.setItem(CHAVE, JSON.stringify(docs));
            return true;
        } catch {
            return false;
        }
    }

    /* O vault é o espelho em disco: tenta-se sempre gravar — o Vault.save
       decide se vai por handle local, API remota ou recusa (sem vault). */
    async function guardar() {
        guardarLocais();
        desenhar();
        if (typeof pushDebounced === 'function') pushDebounced();

        if (!window.Vault) return;

        let resultado = null;
        try {
            resultado = await Vault.save(FICHEIRO_VAULT, JSON.stringify(docs, null, 2));
        } catch {
            return;
        }

        if (!resultado || resultado.ok) return;
        if (resultado.reason === 'conflito') {
            toast('O pdfs.json mudou no vault. Nada foi sobrescrito.', 'warn');
        }
    }

    /* ── Textos auxiliares ──────────────────────────────── */

    const normalizar = (t) => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

    const tamanhoLegivel = (bytes) => {
        const b = Number(bytes) || 0;
        if (b < 1024) return `${b} B`;
        if (b < 1024 * 1024) return `${Math.round(b / 1024)} KB`;
        return `${(b / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
    };

    function dataLegivel(iso) {
        if (!iso) return TEXTOS.semData;
        const d = new Date(`${iso}T00:00:00`);
        if (Number.isNaN(d.getTime())) return TEXTOS.semData;

        return d.toLocaleDateString('pt-PT', { day: '2-digit', month: 'short', year: 'numeric' });
    }

    const hoje = () => {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    const novoId = () => `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

    /* ── Normalização ───────────────────────────────────── */

    function ordenar(lista) {
        return lista.slice().sort((a, b) => {
            if (a.data && b.data) return a.data < b.data ? 1 : a.data > b.data ? -1 : a.titulo.localeCompare(b.titulo, 'pt');
            if (a.data) return -1;
            if (b.data) return 1;
            return a.titulo.localeCompare(b.titulo, 'pt');
        });
    }

    function normalizarEntrada(bruta) {
        const data = typeof bruta.data === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(bruta.data) ? bruta.data : '';
        const base = {
            id: String(bruta.id),
            titulo: String(bruta.titulo).trim(),
            categoria: String(bruta.categoria || '').trim(),
            data,
            favorito: !!bruta.favorito,
        };

        if (bruta.tipo === 'link') {
            if (bruta.alvo) return { ...base, tipo: 'link', alvo: String(bruta.alvo) };
            return { ...base, tipo: 'link', url: String(bruta.url || '').trim() };
        }

        return { ...base, tipo: 'ficheiro', ficheiro: String(bruta.ficheiro || base.titulo), tamanho: Number(bruta.tamanho) || 0 };
    }

    /* Um link interno só faz sentido se apontar para algo que ainda existe. */
    function sanear() {
        const validos = new Set(docs.filter((d) => d.tipo === 'ficheiro' || d.url).map((d) => d.id));
        const vistos = new Set();

        docs = docs.filter((doc) => {
            if (doc.tipo === 'link' && doc.alvo && !validos.has(doc.alvo)) return false;
            if (vistos.has(doc.id)) return false;
            vistos.add(doc.id);
            return true;
        });
    }

    const porId = (id) => docs.find((d) => d.id === id);

    /* O URL de visualização: blob do IndexedDB, cópia do servidor,
       link remoto ou o alvo interno (por esta ordem). */
    async function urlDe(doc) {
        if (urls.has(doc.id)) return urls.get(doc.id);

        let url = '';

        if (doc.tipo === 'link') {
            if (doc.alvo) {
                const alvo = porId(doc.alvo);
                url = alvo ? await urlDe(alvo) : '';
            } else {
                url = doc.url;
            }
        } else {
            let blob = null;
            try {
                blob = await lerFicheiro(doc.id);
            } catch { blob = null; }
            if (!blob) blob = await buscarFicheiroRemoto(doc);
            if (blob) url = URL.createObjectURL(blob);
        }

        urls.set(doc.id, url);
        return url;
    }

    function libertarUrls() {
        for (const url of urls.values()) {
            if (url.startsWith('blob:')) URL.revokeObjectURL(url);
        }
        urls = new Map();
        pdfJsCache.clear();
    }

    /* ── Cartões ────────────────────────────────────────── */

    function montarCard(doc) {
        const li = document.createElement('li');
        li.className = 'pdf-card';
        li.dataset.pdfId = doc.id;
        li.dataset.pdfCategory = normalizar(doc.categoria);
        li.dataset.pdfKind = doc.tipo;
        li.dataset.pdfFav = doc.favorito ? '1' : '0';
        li.dataset.pdfText = normalizar([
            doc.titulo,
            doc.categoria,
            doc.tipo === 'link' && doc.alvo ? (porId(doc.alvo)?.titulo || '') : '',
        ].join(' '));

        const previa = document.createElement('div');
        previa.className = 'pdf-card-preview';
        montarPreview(doc, previa);

        const corpo = document.createElement('div');
        corpo.className = 'pdf-card-body';

        const titulo = document.createElement('p');
        titulo.className = 'pdf-card-title';
        titulo.title = doc.titulo;
        titulo.textContent = doc.titulo;
        corpo.append(titulo);

        const meta = document.createElement('div');
        meta.className = 'pdf-card-meta';

        const data = document.createElement('time');
        data.className = 'pdf-card-date';
        if (doc.data) data.dateTime = doc.data;
        data.textContent = dataLegivel(doc.data);
        meta.append(data);

        if (doc.tipo === 'ficheiro' && doc.tamanho) {
            const tamanho = document.createElement('span');
            tamanho.className = 'pdf-card-size';
            tamanho.textContent = `· ${tamanhoLegivel(doc.tamanho)}`;
            meta.append(tamanho);
        }

        if (doc.tipo === 'link' && doc.alvo) {
            const aponta = document.createElement('span');
            aponta.className = 'pdf-card-target';
            aponta.textContent = `· ${TEXTOS.dentroDe.replace('{titulo}', porId(doc.alvo)?.titulo || '?')}`;
            meta.append(aponta);
        }

        if (doc.categoria) {
            const categoria = document.createElement('span');
            categoria.className = 'pdf-card-category';
            categoria.textContent = doc.categoria;
            meta.append(categoria);
        }

        corpo.append(meta);

        const accoes = document.createElement('div');
        accoes.className = 'pdf-card-actions';

        const ver = document.createElement('button');
        ver.type = 'button';
        ver.className = 'pdf-action pdf-action-primary';
        ver.dataset.pdfOpen = doc.id;
        ver.append(icone('i-eye'), textoBotao(TEXTOS.ver));

        const baixar = document.createElement('a');
        baixar.className = 'pdf-action pdf-action-secondary';
        baixar.dataset.pdfDownload = doc.id;
        baixar.href = '#';
        baixar.download = doc.tipo === 'ficheiro' ? doc.ficheiro : '';
        baixar.append(icone('i-download'), textoBotao(TEXTOS.baixar));

        const favorito = document.createElement('button');
        favorito.type = 'button';
        favorito.className = `pdf-action pdf-action-secondary pdf-fav${doc.favorito ? ' is-fav' : ''}`;
        favorito.title = doc.favorito ? 'Remover dos favoritos' : 'Adicionar aos favoritos';
        favorito.setAttribute('aria-label', `${doc.favorito ? 'Remover dos favoritos' : 'Adicionar aos favoritos'}: ${doc.titulo}`);
        favorito.setAttribute('aria-pressed', String(!!doc.favorito));
        favorito.append(icone('i-star'));
        favorito.addEventListener('click', async (evento) => {
            evento.stopPropagation();
            doc.favorito = !doc.favorito;
            try { await guardar(); } catch { /* segue */ }
        });

        const remover = document.createElement('button');
        remover.type = 'button';
        remover.className = 'pdf-action pdf-action-danger';
        remover.dataset.pdfRemove = doc.id;
        remover.title = TEXTOS.remover;
        remover.setAttribute('aria-label', `${TEXTOS.remover}: ${doc.titulo}`);
        remover.append(icone('i-trash'));

        accoes.append(ver, baixar, favorito, remover);
        corpo.append(accoes);

        li.append(previa, corpo);
        return li;
    }

    function icone(nome) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('class', 'icon pdf-action-icon');
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', `#${nome}`);
        svg.append(use);
        return svg;
    }

    function textoBotao(texto) {
        const span = document.createElement('span');
        span.textContent = texto;
        return span;
    }

    /* ── Filtros e desenho ──────────────────────────────── */

    function categorias() {
        const mapa = new Map();

        for (const doc of docs) {
            if (!doc.categoria) continue;
            const chave = normalizar(doc.categoria);
            if (!mapa.has(chave)) mapa.set(chave, doc.categoria);
        }

        return [...mapa.entries()].sort((a, b) => a[1].localeCompare(b[1], 'pt'));
    }

    function aplicar() {
        const grelha = document.getElementById('pdf-grid');
        if (!grelha) return;

        let mostrados = 0;

        for (const card of grelha.querySelectorAll('.pdf-card')) {
            const combina = card.dataset.pdfText.includes(termos)
                && (filtroActivo === 'todos'
                    || (filtroActivo === 'favoritos' ? card.dataset.pdfFav === '1' : card.dataset.pdfCategory === filtroActivo));
            card.hidden = !combina;
            if (combina) mostrados += 1;
        }

        const vazio = document.getElementById('pdf-empty');
        const semResultados = document.getElementById('pdf-no-results');
        const estado = document.getElementById('pdf-status');

        if (vazio) vazio.hidden = docs.length > 0;
        if (semResultados) {
            semResultados.hidden = !(mostrados === 0 && docs.length > 0);
            semResultados.textContent = TEXTOS.nenhum.replace('{termo}', termos);
        }
        if (estado) {
            estado.textContent = docs.length > 0
                ? TEXTOS.aMostrar.replace('{shown}', String(mostrados)).replace('{total}', String(docs.length))
                : '';
        }

        const filtros = document.getElementById('pdf-filters');
        if (filtros) {
            filtros.querySelectorAll('[data-pdf-filter]').forEach((botao) => {
                botao.setAttribute('aria-pressed', String(botao.dataset.pdfFilter === filtroActivo));
            });
        }
    }

    function desenhar() {
        const grelha = document.getElementById('pdf-grid');
        const contagem = document.getElementById('pdf-count');
        const filtros = document.getElementById('pdf-filters');
        if (!grelha) return;

        grelha.replaceChildren(...docs.map(montarCard));

        if (contagem) contagem.textContent = TEXTOS.documentos.replace('{total}', String(docs.length));

        const stats = document.getElementById('pdf-stats');
        if (stats) {
            stats.replaceChildren();
            if (docs.length > 0) {
                const totalBytes = docs.reduce((a, d) => a + (Number(d.tamanho) || 0), 0);
                const porCat = new Map();
                for (const d of docs) {
                    const nome = (d.categoria || '').trim() || TEXTOS.semCategoria;
                    porCat.set(nome, (porCat.get(nome) || 0) + 1);
                }
                const partes = [
                    `${docs.length} ${docs.length === 1 ? 'documento' : 'documentos'}`,
                    tamanhoLegivel(totalBytes),
                    ...[...porCat.entries()]
                        .sort((a, b) => b[1] - a[1])
                        .slice(0, 4)
                        .map(([nome, n]) => `${nome} (${n})`),
                ];
                partes.forEach((t, i) => {
                    const s = document.createElement('span');
                    s.textContent = t;
                    if (i === 0) s.className = 'font-medium text-muted';
                    stats.append(s);
                });
            }
        }

        if (filtros) {
            const lista = categorias();

            // Um filtro que já não existe volta a "Todos".
            if (filtroActivo !== 'todos' && filtroActivo !== 'favoritos' && !lista.some(([chave]) => chave === filtroActivo)) filtroActivo = 'todos';

            filtros.hidden = docs.length === 0;
            const temFavoritos = docs.some((d) => d.favorito);
            filtros.replaceChildren(
                ...[
                    botaoFiltro('todos', TEXTOS.todos),
                    ...(temFavoritos ? [botaoFiltro('favoritos', '★ Favoritos')] : []),
                    ...lista.map(([chave, nome]) => botaoFiltro(chave, nome)),
                ],
            );
        }

        desenharOpcoes();
        aplicar();
    }

    function botaoFiltro(chave, nome) {
        const botao = document.createElement('button');
        botao.type = 'button';
        botao.className = 'pdf-filter';
        botao.dataset.pdfFilter = chave;
        botao.textContent = nome;
        return botao;
    }

    /* ── Visualizador ───────────────────────────────────── */

    const dialogo = () => document.getElementById('pdf-viewer');
    const frame = () => document.getElementById('pdf-viewer-frame');

    async function abrir(id) {
        const doc = porId(id);
        if (!doc) return;

        docAberto = doc;
        const campoTexto = document.getElementById('pdf-cite-text');
        if (campoTexto) campoTexto.value = '';
        const campoPagina = document.getElementById('pdf-cite-page');
        if (campoPagina) campoPagina.value = '';

        const url = await urlDe(doc);
        if (!url) {
            toast('Este ficheiro ainda só existe no outro aparelho.', 'error');
            return;
        }

        mostrarNoDialogo(doc, url);
    }

    function escolherAbertura(id) {
        const doc = porId(id);
        const escolha = document.getElementById('pdf-open-choice');
        if (!doc || !escolha) return;
        pdfOpenChoiceId = id;
        document.getElementById('pdf-open-choice-title').textContent = doc.titulo;
        escolha.showModal();
    }

    async function urlParaAbrirExternamente(doc, visitados = new Set()) {
        if (!doc || visitados.has(doc.id)) return '';
        visitados.add(doc.id);
        if (doc.tipo === 'link') {
            if (doc.url) return doc.url;
            return urlParaAbrirExternamente(porId(doc.alvo), visitados);
        }
        if (doc.tipo !== 'ficheiro') return '';

        if (externalBlobUrls.has(doc.id)) return externalBlobUrls.get(doc.id);
        let blob = null;
        try { blob = await lerFicheiro(doc.id); } catch { blob = null; }
        if (!blob) blob = await buscarFicheiroRemoto(doc);
        if (!blob) return '';

        const pdfBlob = blob.type === 'application/pdf'
            ? blob
            : new Blob([blob], { type: 'application/pdf' });
        const url = URL.createObjectURL(pdfBlob);
        externalBlobUrls.set(doc.id, url);
        return url;
    }

    async function abrirExternamente(id) {
        const doc = porId(id);
        if (!doc) return;

        let novaJanela = null;
        try {
            novaJanela = window.open('about:blank', '_blank');
        } catch {
            toast('O navegador bloqueou a abertura do novo separador.', 'warn');
            return;
        }
        if (!novaJanela) {
            toast('Permite pop-ups para abrir o PDF num novo separador.', 'warn');
            return;
        }

        try {
            const url = await urlParaAbrirExternamente(doc);
            if (!url) {
                novaJanela.close();
                toast('Não foi possível obter o ficheiro PDF neste aparelho.', 'error');
                return;
            }
            novaJanela.opener = null;
            novaJanela.location.replace(url);
        } catch {
            novaJanela.close();
            toast('Não foi possível abrir o PDF noutro separador.', 'error');
        }
    }

    function mostrarNoDialogo(doc, url) {
        aplicarMax(false);
        document.getElementById('pdf-viewer-title').textContent = doc.titulo;
        const link = document.getElementById('pdf-viewer-link');
        link.dataset.pdfUrl = url;
        link.title = `Abrir “${doc.titulo}” noutro separador`;
        link.setAttribute('aria-label', `Abrir “${doc.titulo}” noutro separador`);
        const baixar = document.getElementById('pdf-viewer-download');
        if (baixar) baixar.classList.toggle('hidden', doc.tipo === 'link' && !!doc.url);
        abrirNoWorkspace(doc, url);
        dialogo().showModal();
        focarVisor();
    }

    function abrirNoWorkspace(doc, url) {
        if (!openPdfs.has(doc.id)) {
            openPdfs.set(doc.id, {
                doc,
                url,
                pdf: null,
                page: 1,
                numPages: 1,
                zoom: 1,
                renderToken: 0,
                pageObserver: null,
                renderTasks: new Map(),
                renderingPages: new Map(),
                onContentScroll: null,
                scrollRaf: 0,
            });
        }
        activePdfId = doc.id;
        docAberto = doc;
        const link = document.getElementById('pdf-viewer-link');
        if (link) {
            link.dataset.pdfUrl = url;
            link.title = `Abrir “${doc.titulo}” noutro separador`;
            link.setAttribute('aria-label', `Abrir “${doc.titulo}” noutro separador`);
        }
        const baixar = document.getElementById('pdf-viewer-download');
        if (baixar) baixar.classList.toggle('hidden', doc.tipo === 'link' && !!doc.url);
        desenharWorkspace();
        carregarPdfNoPainel(doc.id);
    }

    function desenharWorkspace() {
        const tabs = document.getElementById('pdf-workspace-tabs');
        const panels = document.getElementById('pdf-workspace-panels');
        if (!tabs || !panels) return;

        tabs.replaceChildren();
        for (const [id, state] of openPdfs) {
            const tab = document.createElement('button');
            tab.type = 'button';
            tab.className = `pdf-workspace-tab${id === activePdfId ? ' is-active' : ''}`;
            tab.dataset.pdfTab = id;
            tab.draggable = true;
            tab.setAttribute('role', 'tab');
            tab.setAttribute('aria-selected', String(id === activePdfId));

            const titulo = document.createElement('span');
            titulo.className = 'pdf-workspace-tab-title';
            titulo.textContent = state.doc.titulo;
            const fechar = document.createElement('span');
            fechar.className = 'pdf-workspace-tab-close';
            fechar.dataset.pdfTabClose = id;
            fechar.textContent = '×';
            fechar.setAttribute('aria-label', `Fechar ${state.doc.titulo}`);
            tab.append(titulo, fechar);
            tabs.append(tab);
        }

        panels.className = `pdf-workspace-panels layout-${workspaceLayout}`;
        panels.replaceChildren();
        let primeiro = true;
        for (const [id, state] of openPdfs) {
            if (!primeiro && workspaceLayout === 'side') {
                const resizer = document.createElement('div');
                resizer.className = 'pdf-panel-resizer';
                resizer.dataset.pdfResizer = 'true';
                panels.append(resizer);
            }
            primeiro = false;

            const panel = document.createElement('section');
            panel.className = `pdf-panel${id === activePdfId ? ' is-active' : ''}`;
            panel.dataset.pdfPanel = id;
            panel.draggable = false;
            panel.innerHTML = `
                <header class="pdf-panel-header" draggable="true">
                    <span class="pdf-panel-title" title=""></span>
                    <div class="pdf-page-control">
                        <button type="button" class="pdf-control-btn pdf-page-prev" title="Página anterior" aria-label="Página anterior">
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>
                        </button>
                        <input class="pdf-panel-page" type="number" min="1" title="Página atual" aria-label="Página atual">
                        <span class="pdf-panel-total"></span>
                        <button type="button" class="pdf-control-btn pdf-page-next" title="Página seguinte" aria-label="Página seguinte">
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>
                        </button>
                    </div>
                    <div class="pdf-zoom-control">
                        <button type="button" class="pdf-control-btn pdf-zoom-out" title="Diminuir zoom" aria-label="Diminuir zoom">
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/></svg>
                        </button>
                        <span class="pdf-panel-zoom"></span>
                        <button type="button" class="pdf-control-btn pdf-zoom-in" title="Aumentar zoom" aria-label="Aumentar zoom">
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
                        </button>
                    </div>
                    <button type="button" class="pdf-control-btn pdf-fit-width" title="Ajustar à largura" aria-label="Ajustar à largura">
                        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7V5h2M20 7V5h-2M4 17v2h2m14-2v2h-2M8 12h8m-3-3 3 3-3 3"/></svg>
                    </button>
                    <button type="button" class="pdf-control-btn pdf-panel-external" title="Abrir num novo separador" aria-label="Abrir num novo separador">
                        <svg class="icon h-3.5 w-3.5"><use href="#i-external"/></svg>
                    </button>
                </header>
                <div class="pdf-panel-content"><div class="pdf-panel-loading">A carregar PDF…</div></div>
            `;
            panel.querySelector('.pdf-panel-title').textContent = state.doc.titulo;
            panel.querySelector('.pdf-panel-title').title = state.doc.titulo;
            panel.querySelector('.pdf-panel-page').value = String(state.page);
            panel.querySelector('.pdf-panel-total').textContent = `/ ${state.numPages}`;
            panel.querySelector('.pdf-panel-zoom').textContent = `${Math.round(state.zoom * 100)}%`;
            panels.append(panel);
        }

        const tituloVisor = document.getElementById('pdf-viewer-title');
        const ativo = openPdfs.get(activePdfId);
        if (ativo) {
            docAberto = ativo.doc;
            const link = document.getElementById('pdf-viewer-link');
            if (link) {
                link.dataset.pdfUrl = ativo.url;
                link.title = `Abrir “${ativo.doc.titulo}” noutro separador`;
                link.setAttribute('aria-label', `Abrir “${ativo.doc.titulo}” noutro separador`);
            }
            document.getElementById('pdf-viewer-download')?.classList.toggle(
                'hidden', ativo.doc.tipo === 'link' && !!ativo.doc.url,
            );
        }
        if (tituloVisor) {
            tituloVisor.textContent = openPdfs.size > 1
                ? `${openPdfs.size} PDFs abertos`
                : (openPdfs.get(activePdfId)?.doc.titulo || 'PDF');
        }
        document.getElementById('pdf-layout-side')?.setAttribute('aria-pressed', String(workspaceLayout === 'side'));
        document.getElementById('pdf-layout-tabs')?.setAttribute('aria-pressed', String(workspaceLayout === 'tabs'));

        for (const [id, state] of openPdfs) {
            carregarPdfNoPainel(id).catch(() => mostrarErroPdf(id));
        }
    }

    function cancelarRenderizacaoPainel(state) {
        if (!state) return;
        state.renderToken += 1;
        state.pageObserver?.disconnect();
        state.pageObserver = null;
        for (const task of state.renderTasks.values()) {
            try { task.cancel(); } catch { /* segue */ }
        }
        state.renderTasks.clear();
        state.renderingPages.clear();
        if (state.onContentScroll) {
            state.onContentScroll.target?.removeEventListener('scroll', state.onContentScroll.handler);
            state.onContentScroll = null;
        }
        if (state.scrollRaf) cancelAnimationFrame(state.scrollRaf);
    }

    function fecharPdfNoWorkspace(id) {
        const state = openPdfs.get(id);
        cancelarRenderizacaoPainel(state);
        openPdfs.delete(id);
        if (activePdfId === id) {
            activePdfId = openPdfs.keys().next().value || null;
        }
        if (!openPdfs.size) {
            fechar();
            return;
        }
        if (activePdfId) {
            docAberto = openPdfs.get(activePdfId)?.doc || null;
        }
        desenharWorkspace();
    }

    function alterarPagina(id, novaPagina) {
        const state = openPdfs.get(id);
        if (!state) return;
        state.page = Math.max(1, Math.min(state.numPages, Number(novaPagina) || 1));
        irParaPagina(id, state.page);
        if (document.getElementById('pdf-sync-navigation')?.checked) {
            for (const [otherId, other] of openPdfs) {
                if (otherId !== id) {
                    other.page = Math.min(other.numPages, state.page);
                    irParaPagina(otherId, other.page);
                }
            }
        }
    }

    function alterarZoom(id, novoZoom) {
        const state = openPdfs.get(id);
        if (!state) return;
        state.zoom = Math.max(.5, Math.min(3, novoZoom));
        if (document.getElementById('pdf-sync-navigation')?.checked) {
            for (const [otherId, other] of openPdfs) {
                if (otherId !== id) {
                    other.zoom = state.zoom;
                    renderizarPainelPdf(otherId).catch(() => mostrarErroPdf(otherId));
                }
            }
        }
        renderizarPainelPdf(id).catch(() => mostrarErroPdf(id));
    }

    function irParaPagina(id, numero, comportamento = 'smooth') {
        const panel = document.querySelector(`[data-pdf-panel="${CSS.escape(id)}"]`);
        const slot = panel?.querySelector(`[data-pdf-page-number="${numero}"]`);
        const content = panel?.querySelector('.pdf-panel-content');
        const stack = panel?.querySelector('.pdf-page-stack');
        if (!slot || !content || !stack) return;
        content.scrollTo({
            top: Math.max(0, slot.offsetTop - stack.offsetTop),
            behavior: comportamento,
        });
        const input = panel.querySelector('.pdf-panel-page');
        if (input) input.value = String(numero);
    }

    function reordenarAbertos(idOrigem, idDestino) {
        if (!idOrigem || !idDestino || idOrigem === idDestino) return;
        const entries = [...openPdfs.entries()];
        const origem = entries.find(([id]) => id === idOrigem);
        if (!origem) return;
        const filtradas = entries.filter(([id]) => id !== idOrigem);
        const destino = filtradas.findIndex(([id]) => id === idDestino);
        filtradas.splice(destino < 0 ? filtradas.length : destino, 0, origem);
        openPdfs.clear();
        filtradas.forEach((entry) => openPdfs.set(entry[0], entry[1]));
        desenharWorkspace();
    }

    async function carregarPdfNoPainel(id) {
        const state = openPdfs.get(id);
        const panel = document.querySelector(`[data-pdf-panel="${CSS.escape(id)}"]`);
        if (!state || !panel) return;

        if (!state.pdf) {
            try {
                state.pdf = await obterPdfJsDoc(state.doc);
                if (!state.pdf) {
                    mostrarErroPdf(id);
                    return;
                }
                state.numPages = state.pdf.numPages;
                panel.querySelector('.pdf-panel-total').textContent = `/ ${state.numPages}`;
            } catch {
                mostrarErroPdf(id);
                return;
            }
        }

        await renderizarPainelPdf(id);
    }

    async function renderizarPainelPdf(id) {
        const state = openPdfs.get(id);
        const panel = document.querySelector(`[data-pdf-panel="${CSS.escape(id)}"]`);
        if (!state || !panel || !state.pdf) return;

        const content = panel.querySelector('.pdf-panel-content');
        const token = ++state.renderToken;
        state.pageObserver?.disconnect();
        state.pageObserver = null;
        for (const task of state.renderTasks.values()) {
            try { task.cancel(); } catch { /* segue */ }
        }
        state.renderTasks.clear();
        state.renderingPages.clear();
        state.page = Math.max(1, Math.min(state.numPages, Number(state.page) || 1));
        const stack = document.createElement('div');
        stack.className = 'pdf-page-stack';
        const slots = [];
        for (let numero = 1; numero <= state.numPages; numero += 1) {
            const slot = document.createElement('div');
            slot.className = 'pdf-page-slot';
            slot.dataset.pdfPageNumber = String(numero);
            slot.setAttribute('aria-label', `Página ${numero}`);
            slots.push(slot);
            stack.append(slot);
        }
        content.replaceChildren(stack);
        panel.querySelector('.pdf-panel-total').textContent = `/ ${state.numPages}`;
        panel.querySelector('.pdf-panel-zoom').textContent = `${Math.round(state.zoom * 100)}%`;

        const renderPagina = (numero) => {
            renderizarPaginaPainel(id, numero, token).catch((erro) => {
                if (erro?.name !== 'RenderingCancelledException' && token === state.renderToken) {
                    mostrarErroPdf(id, numero);
                }
            });
        };
        if ('IntersectionObserver' in window) {
            state.pageObserver = new IntersectionObserver((entries) => {
                for (const entry of entries) {
                    if (!entry.isIntersecting) continue;
                    const numero = Number(entry.target.dataset.pdfPageNumber);
                    renderPagina(numero - 1);
                    renderPagina(numero);
                    renderPagina(numero + 1);
                }
            }, { root: content, rootMargin: '480px 0px', threshold: .01 });
            slots.forEach((slot) => state.pageObserver.observe(slot));
        } else {
            slots.forEach((slot) => renderPagina(Number(slot.dataset.pdfPageNumber)));
        }

        if (state.onContentScroll) {
            state.onContentScroll.target?.removeEventListener('scroll', state.onContentScroll.handler);
        }
        const aoRolar = () => {
            if (state.scrollRaf) cancelAnimationFrame(state.scrollRaf);
            state.scrollRaf = requestAnimationFrame(() => {
                state.scrollRaf = 0;
                if (!openPdfs.has(id) || token !== state.renderToken) return;
                const rect = content.getBoundingClientRect();
                const centro = document.elementFromPoint(
                    rect.left + rect.width / 2,
                    rect.top + rect.height / 2,
                )?.closest('.pdf-page-slot');
                let numero = Number(centro?.dataset.pdfPageNumber);
                if (!numero) {
                    const alvo = content.scrollTop + 72;
                    let baixo = 0;
                    let alto = slots.length - 1;
                    while (baixo < alto) {
                        const meio = Math.ceil((baixo + alto) / 2);
                        if (slots[meio].offsetTop <= alvo) baixo = meio;
                        else alto = meio - 1;
                    }
                    numero = baixo + 1;
                }
                if (state.page === numero) return;
                state.page = numero;
                const input = panel.querySelector('.pdf-panel-page');
                if (input) input.value = String(numero);
                if (document.getElementById('pdf-sync-navigation')?.checked) {
                    for (const [otherId, other] of openPdfs) {
                        if (otherId === id) continue;
                        const outraPagina = Math.min(other.numPages, numero);
                        if (other.page === outraPagina) continue;
                        other.page = outraPagina;
                        irParaPagina(otherId, outraPagina);
                    }
                }
            });
        };
        content.addEventListener('scroll', aoRolar, { passive: true });
        state.onContentScroll = { target: content, handler: aoRolar };
        irParaPagina(id, state.page, 'auto');
    }

    async function renderizarPaginaPainel(id, numero, token) {
        const state = openPdfs.get(id);
        const panel = document.querySelector(`[data-pdf-panel="${CSS.escape(id)}"]`);
        const slot = panel?.querySelector(`[data-pdf-page-number="${numero}"]`);
        if (!state || !panel || !slot || numero < 1 || numero > state.numPages
            || token !== state.renderToken || state.renderingPages.has(numero)) return;
        state.renderingPages.set(numero, token);
        let task = null;
        try {
            const page = await state.pdf.getPage(numero);
            if (!openPdfs.has(id) || token !== state.renderToken) return;
            const content = panel.querySelector('.pdf-panel-content');
            const base = page.getViewport({ scale: 1 });
            const larguraDisponivel = Math.max(160, content.clientWidth - 28);
            const viewport = page.getViewport({
                scale: (larguraDisponivel / base.width) * state.zoom,
            });
            slot.style.aspectRatio = `${base.width} / ${base.height}`;
            slot.style.width = `${Math.max(larguraDisponivel, viewport.width)}px`;
            const canvas = document.createElement('canvas');
            canvas.width = Math.ceil(viewport.width);
            canvas.height = Math.ceil(viewport.height);
            canvas.style.width = `${viewport.width}px`;
            canvas.style.height = `${viewport.height}px`;
            task = page.render({ canvasContext: canvas.getContext('2d'), viewport });
            state.renderTasks.set(numero, task);
            await task.promise;
            if (!openPdfs.has(id) || token !== state.renderToken) return;
            slot.replaceChildren(canvas);
        } finally {
            if (state.renderTasks.get(numero) === task) state.renderTasks.delete(numero);
            if (state.renderingPages.get(numero) === token) state.renderingPages.delete(numero);
        }
    }

    function mostrarErroPdf(id, numero) {
        const panel = document.querySelector(`[data-pdf-panel="${CSS.escape(id)}"]`);
        if (!panel) return;
        const slot = numero
            ? panel.querySelector(`[data-pdf-page-number="${numero}"]`)
            : panel.querySelector('.pdf-panel-content');
        if (slot) slot.innerHTML = '<div class="pdf-panel-error">Não foi possível renderizar esta página.</div>';
    }

    /* O foco tem de ficar no diálogo, senão as teclas vão parar ao PDF.
       O visualizador nativo rouba-o ao carregar, por isso se insiste
       algumas vezes e só durante meio segundo. */
    function focarVisor(tentativa = 0) {
        const fecharBotao = document.getElementById('pdf-viewer-close');
        if (fecharBotao) fecharBotao.focus({ preventScroll: true });

        if (tentativa < 6 && document.activeElement === frame()) {
            setTimeout(() => focarVisor(tentativa + 1), 80);
        }
    }

    function fechar() {
        const dlg = dialogo();
        docAberto = null;
        openPdfs.clear();
        activePdfId = null;
        const panels = document.getElementById('pdf-workspace-panels');
        const tabs = document.getElementById('pdf-workspace-tabs');
        if (panels) panels.replaceChildren();
        if (tabs) tabs.replaceChildren();
        if (!dlg.open) {
            frame().src = 'about:blank';
            return;
        }
        aplicarMax(false);
        dlg.close();
    }

    /* Citações e resumos: o visor nativo não permite sublinhar, por isso
       cola-se aqui o trecho e ele segue formatado para as Notas do Dia. */
    function guardarCitacao(tipo) {
        const campo = document.getElementById('pdf-cite-text');
        const texto = (campo?.value || '').trim();
        if (!texto) {
            toast('Escreve ou cola primeiro a citação.', 'warn');
            campo?.focus();
            return;
        }

        const pagina = (document.getElementById('pdf-cite-page')?.value || '').trim();
        const titulo = docAberto?.titulo || 'PDF';
        const data = new Date().toLocaleDateString('pt-PT', { day: '2-digit', month: 'short' });
        const onde = pagina ? `, p. ${pagina}` : '';

        const md = tipo === 'resumo'
            ? `**Resumo — ${titulo}${onde} (${data}):** ${texto.replace(/\s+/g, ' ')}`
            : `> ${texto.replace(/\n/g, '\n> ')}\n> — ${titulo}${onde} (${data})`;

        const ok = window.StudyJournal && typeof window.StudyJournal.adicionarANotas === 'function'
            ? window.StudyJournal.adicionarANotas(md)
            : false;

        if (ok) {
            campo.value = '';
            toast(tipo === 'resumo' ? 'Resumo guardado nas Notas do Dia.' : 'Citação guardada nas Notas do Dia.', 'success');
        } else {
            toast('Não foi possível guardar nas notas.', 'error');
        }
    }

    /* Ecrã inteiro: pede-se o nativo e, em paralelo, aplica-se a classe
       que dá o aspeto máximo. Se a API for recusada, continua a funcionar. */
    function aplicarMax(valor) {
        const dlg = dialogo();
        if (!dlg) return;

        dlg.classList.toggle('pdf-viewer-max', valor);

        const botao = document.getElementById('pdf-viewer-full');
        if (botao) {
            botao.setAttribute('aria-pressed', String(valor));
            botao.setAttribute('aria-label', valor ? 'Sair do ecrã inteiro' : 'Ecrã inteiro');
            botao.title = valor ? 'Sair do ecrã inteiro (F)' : 'Ecrã inteiro (F)';
            botao.querySelector('use').setAttribute('href', valor ? '#i-collapse' : '#i-expand');
            const texto = botao.querySelector('span');
            if (texto) texto.textContent = valor ? 'Sair do ecrã inteiro' : 'Ecrã inteiro';
        }
    }

    function alternarMax() {
        const dlg = dialogo();
        if (!dlg) return;

        const alvo = !dlg.classList.contains('pdf-viewer-max');
        aplicarMax(alvo);

        // A classe já garante o ecrã inteiro dentro da janela; o fullscreen
        // nativo (que esconde a barra do browser) é só um extra best-effort.
        try {
            if (alvo && dlg.requestFullscreen) {
                const pedido = dlg.requestFullscreen();
                if (pedido && pedido.catch) pedido.catch(() => {});
            } else if (!alvo && document.fullscreenElement) {
                const saida = document.exitFullscreen();
                if (saida && saida.catch) saida.catch(() => {});
            }
        } catch { /* segue com o modo máximo da classe */ }
    }

    async function descarregar(id) {
        const doc = porId(id);
        if (!doc) return;

        if (doc.tipo === 'link' && doc.url) {
            window.open(doc.url, '_blank', 'noopener');
            return;
        }

        const url = await urlDe(doc);
        if (!url) {
            toast('Este ficheiro ainda só existe no outro aparelho.', 'error');
            return;
        }

        const a = document.createElement('a');
        a.href = url;
        a.download = doc.tipo === 'ficheiro'
            ? doc.ficheiro
            : (porId(doc.alvo)?.ficheiro || `${doc.titulo}.pdf`);
        document.body.append(a);
        a.click();
        a.remove();
    }

    async function apagar(id) {
        const doc = porId(id);
        if (!doc) return;
        if (!confirm(`Remover “${doc.titulo}” da galeria?`)) return;

        // Links que apontam para este documento deixavam de resolver.
        const dependentes = docs.filter((d) => d.tipo === 'link' && d.alvo === id);
        if (dependentes.length > 0
            && !confirm(`${dependentes.length} link(s) apontam para este PDF. Remover também?`)) {
            return;
        }

        const doomed = new Set([id, ...dependentes.map((d) => d.id)]);

        registarApagados([...doomed]);
        for (const alvo of doomed) {
            const url = urls.get(alvo);
            if (url && url.startsWith('blob:')) URL.revokeObjectURL(url);
            urls.delete(alvo);
            await apagarFicheiro(alvo).catch(() => {});
            await apagarFicheiroRemoto(alvo);
        }

        docs = docs.filter((d) => !doomed.has(d.id));
        await guardar();
        toast(`“${doc.titulo}” removido.`, 'success');
    }

    /* ── Adicionar ──────────────────────────────────────── */

    const form = () => document.getElementById('pdf-form');

    function opcoes() {
        return docs.filter((d) => d.tipo === 'ficheiro' || d.url);
    }

    function desenharOpcoes() {
        const lista = document.getElementById('pdf-target');
        const datalist = document.getElementById('pdf-categorias');

        if (datalist) {
            datalist.replaceChildren();
            for (const [, nome] of categorias()) {
                const opcao = document.createElement('option');
                opcao.value = nome;
                datalist.append(opcao);
            }
        }

        if (!lista) return;

        const anterior = lista.value;
        lista.replaceChildren();

        for (const doc of ordenar(opcoes())) {
            const opcao = document.createElement('option');
            opcao.value = doc.id;
            opcao.textContent = doc.titulo;
            lista.append(opcao);
        }

        if ([...lista.options].some((o) => o.value === anterior)) lista.value = anterior;
    }

    function mostrarCampo(tipo) {
        const ficheiro = document.getElementById('pdf-campo-ficheiro');
        const remoto = document.getElementById('pdf-campo-remoto');
        const interno = document.getElementById('pdf-campo-interno');
        const alvoInterno = document.getElementById('pdf-interno').checked;

        if (ficheiro) ficheiro.hidden = tipo !== 'ficheiro';
        if (remoto) remoto.hidden = tipo !== 'link' || alvoInterno;
        if (interno) interno.hidden = tipo !== 'link';
    }

    function limparFormulario() {
        const dlg = form();
        dlg.querySelector('form').reset();
        dlg.querySelector('#pdf-data').value = hoje();
        desenharOpcoes();
        mostrarCampo('ficheiro');
        dlg.querySelectorAll('[data-pdf-tipo]').forEach((b) => {
            b.setAttribute('aria-pressed', String(b.dataset.pdfTipo === 'ficheiro'));
        });
    }

    function abrirFormulario(tipo = 'ficheiro') {
        limparFormulario();
        const botao = form().querySelector(`[data-pdf-tipo="${tipo}"]`);
        if (botao) botao.click();
        form().showModal();
        const primeiro = form().querySelector('input:not([type=radio]):not([type=file])');
        if (primeiro) primeiro.focus();
    }

    function tituloSugerido(nome) {
        return nome
            .replace(/\.pdf$/i, '')
            .replace(/[_-]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    async function guardarEntrada() {
        const dlg = form();
        const tipo = dlg.querySelector('[data-pdf-tipo][aria-pressed="true"]').dataset.pdfTipo;
        const tituloCampo = dlg.querySelector('#pdf-titulo');
        const dataCampo = dlg.querySelector('#pdf-data');
        const categoriaCampo = dlg.querySelector('#pdf-categoria');
        const titulo = tituloCampo.value.trim();
        const data = dataCampo.value;
        const categoria = categoriaCampo.value.trim();

        if (!titulo) {
            tituloCampo.focus();
            toast('Dá um título ao documento.', 'warn');
            return;
        }

        const base = { titulo, categoria, data };
        const entradas = [];

        if (tipo === 'ficheiro') {
            const ficheiros = [...dlg.querySelector('#pdf-ficheiro').files]
                .filter((f) => /\.pdf$/i.test(f.type) || /\.pdf$/i.test(f.name));

            if (ficheiros.length === 0) {
                toast('Escolhe pelo menos um ficheiro PDF.', 'warn');
                return;
            }

            ficheiros.forEach((ficheiro) => {
                entradas.push({
                    ...base,
                    id: novoId(),
                    tipo: 'ficheiro',
                    ficheiro: ficheiro.name,
                    tamanho: ficheiro.size,
                    // com vários ficheiros o título vem do nome de cada um
                    titulo: ficheiros.length === 1 ? titulo : tituloSugerido(ficheiro.name),
                    _blob: ficheiro,
                });
            });
        } else if (dlg.querySelector('#pdf-interno').checked) {
            if (opcoes().length === 0) {
                toast('Ainda não há PDFs para apontar.', 'warn');
                return;
            }
            const alvo = dlg.querySelector('#pdf-target').value;
            if (!alvo) {
                toast('Escolhe o PDF a que este link aponta.', 'warn');
                return;
            }
            entradas.push({ ...base, id: novoId(), tipo: 'link', alvo });
        } else {
            const url = dlg.querySelector('#pdf-url').value.trim();
            if (!/^https?:\/\/.+/i.test(url)) {
                dlg.querySelector('#pdf-url').focus();
                toast('O link tem de começar por http:// ou https://.', 'warn');
                return;
            }
            entradas.push({ ...base, id: novoId(), tipo: 'link', url });
        }

        try {
            const grandes = [];
            for (const entrada of entradas) {
                if (entrada._blob) {
                    const blob = entrada._blob;
                    await guardarFicheiro(entrada.id, blob);
                    delete entrada._blob;
                    if (blob.size > FICHEIROS_MAX_BYTES) {
                        grandes.push(entrada.titulo);
                    } else if (await enviarFicheiro(entrada, blob)) {
                        const enviados = lerEnviados();
                        enviados.add(entrada.id);
                        guardarEnviados(enviados);
                    }
                }
                docs.push(entrada);
            }
            if (grandes.length) {
                toast(`“${grandes[0]}” é demasiado grande para sync (>30MB) — fica só neste browser.`, 'warn');
            }
        } catch {
            toast('Não foi possível guardar o ficheiro no browser.', 'error');
            return;
        }

        docs = ordenar(docs);
        await guardar();
        dlg.close();
        toast(entradas.length === 1 ? `“${entradas[0].titulo}” adicionado.` : `${entradas.length} PDFs adicionados.`, 'success');
    }

    async function abrirFicheirosDirectos(files) {
        const ficheiros = [...files].filter((file) =>
            /\.pdf$/i.test(file.name) || /^application\/pdf$/i.test(file.type));
        if (!ficheiros.length) {
            toast('Escolhe pelo menos um ficheiro PDF.', 'warn');
            return;
        }

        const entradas = [];
        try {
            for (const ficheiro of ficheiros) {
                const entrada = {
                    id: novoId(),
                    titulo: tituloSugerido(ficheiro.name),
                    categoria: '',
                    data: hoje(),
                    tipo: 'ficheiro',
                    ficheiro: ficheiro.name,
                    tamanho: ficheiro.size,
                };
                await guardarFicheiro(entrada.id, ficheiro);
                docs.push(entrada);
                entradas.push(entrada);
                if (ficheiro.size <= FICHEIROS_MAX_BYTES) {
                    await enviarFicheiro(entrada, ficheiro);
                }
            }
            docs = ordenar(docs);
            await guardar();
            for (const entrada of entradas) {
                const url = await urlDe(entrada);
                if (url) abrirNoWorkspace(entrada, url);
            }
            dialogo().showModal();
            toast(`${entradas.length} PDF(s) aberto(s).`, 'success');
        } catch {
            toast('Não foi possível abrir os ficheiros PDF.', 'error');
        }
    }

    function desenharSeletorWorkspace() {
        const lista = document.getElementById('pdf-picker-list');
        const pesquisa = normalizar(document.getElementById('pdf-picker-search')?.value || '');
        if (!lista) return;

        lista.replaceChildren();
        const disponiveis = ordenar(docs.filter((doc) => !openPdfs.has(doc.id)))
            .filter((doc) => !pesquisa || normalizar([
                doc.titulo, doc.categoria, doc.ficheiro,
            ].filter(Boolean).join(' ')).includes(pesquisa));

        if (!disponiveis.length) {
            const vazio = document.createElement('p');
            vazio.className = 'pdf-picker-empty';
            vazio.textContent = docs.length
                ? 'Não há outros PDFs disponíveis para adicionar.'
                : 'A biblioteca ainda não tem PDFs.';
            lista.append(vazio);
        }

        for (const doc of disponiveis) {
            const linha = document.createElement('label');
            linha.className = 'pdf-picker-row';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.dataset.pdfPickerId = doc.id;
            checkbox.checked = pdfPickerSelected.has(doc.id);
            const copia = document.createElement('span');
            copia.className = 'pdf-picker-row-copy';
            const titulo = document.createElement('span');
            titulo.className = 'pdf-picker-row-title';
            titulo.textContent = doc.titulo;
            const meta = document.createElement('span');
            meta.className = 'pdf-picker-row-meta';
            meta.textContent = [doc.categoria, doc.tipo === 'link' ? 'Link' : 'PDF']
                .filter(Boolean).join(' · ');
            copia.append(titulo, meta);
            linha.append(checkbox, copia);
            lista.append(linha);
        }

        atualizarBotaoSeletorWorkspace();
    }

    function atualizarBotaoSeletorWorkspace() {
        const botaoAdicionar = document.getElementById('pdf-picker-add');
        if (!botaoAdicionar) return;
        const total = pdfPickerSelected.size;
        botaoAdicionar.disabled = total === 0;
        botaoAdicionar.textContent = total
            ? `Adicionar ${total} PDF${total === 1 ? '' : 's'}`
            : 'Adicionar PDFs';
    }

    function abrirSeletorWorkspace() {
        const seletor = document.getElementById('pdf-workspace-picker');
        if (!seletor) return;
        pdfPickerSelected.clear();
        const pesquisa = document.getElementById('pdf-picker-search');
        if (pesquisa) pesquisa.value = '';
        desenharSeletorWorkspace();
        seletor.showModal();
        pesquisa?.focus({ preventScroll: true });
    }

    async function adicionarSelecionadosWorkspace() {
        const ids = [...pdfPickerSelected];
        let indisponiveis = 0;
        for (const id of ids) {
            const doc = porId(id);
            if (!doc || openPdfs.has(id)) continue;
            const url = await urlDe(doc);
            if (!url) {
                indisponiveis += 1;
                continue;
            }
            abrirNoWorkspace(doc, url);
        }

        document.getElementById('pdf-workspace-picker')?.close();
        if (indisponiveis) {
            toast(`${indisponiveis} PDF(s) ainda não estão disponíveis neste aparelho.`, 'warn');
        }
    }

    /* ── Eventos ────────────────────────────────────────── */

    function ligarOuvintes() {
        const dlg = form();
        const grelha = document.getElementById('pdf-grid');

        if (!window.__pdfsSyncBound) {
            window.__pdfsSyncBound = true;
            window.addEventListener('studyjournal:pull', () => {
                try { atualizarAposSync(); } catch { /* segue */ }
            });
        }

        if (grelha && !grelha.dataset.pdfBound) {
            grelha.dataset.pdfBound = 'true';

            grelha.addEventListener('click', async (evento) => {
                const abrirBotao = evento.target.closest('[data-pdf-open]');
                const removerBotao = evento.target.closest('[data-pdf-remove]');

                if (abrirBotao) escolherAbertura(abrirBotao.dataset.pdfOpen);
                else if (removerBotao) apagar(removerBotao.dataset.pdfRemove);
            });

            grelha.addEventListener('click', (evento) => {
                const link = evento.target.closest('[data-pdf-download]');
                if (!link) return;
                evento.preventDefault();
                descarregar(link.dataset.pdfDownload);
            });
        }

        const filtros = document.getElementById('pdf-filters');
        if (filtros && !filtros.dataset.pdfBound) {
            filtros.dataset.pdfBound = 'true';
            filtros.addEventListener('click', (evento) => {
                const botao = evento.target.closest('[data-pdf-filter]');
                if (!botao) return;
                filtroActivo = botao.dataset.pdfFilter;
                filtros.querySelectorAll('[data-pdf-filter]').forEach((b) => {
                    b.setAttribute('aria-pressed', String(b.dataset.pdfFilter === filtroActivo));
                });
                aplicar();
            });
        }

        if (dlg && !dlg.dataset.pdfBound) {
            dlg.dataset.pdfBound = 'true';

            dlg.addEventListener('click', (evento) => {
                const tipo = evento.target.closest('[data-pdf-tipo]');
                if (tipo) {
                    dlg.querySelectorAll('[data-pdf-tipo]').forEach((b) => {
                        b.setAttribute('aria-pressed', String(b === tipo));
                    });
                    mostrarCampo(tipo.dataset.pdfTipo);
                    return;
                }

                if (evento.target.closest('#pdf-adicionar')) {
                    evento.preventDefault();
                    guardarEntrada();
                    return;
                }

                if (evento.target.closest('[data-pdf-cancelar]')) {
                    evento.preventDefault();
                    dlg.close();
                    return;
                }

                if (evento.target === dlg) dlg.close();
            });

            const interno = dlg.querySelector('#pdf-interno');
            interno.addEventListener('change', () => mostrarCampo('link'));

            // Ao escolher um ficheiro, sugere-se o título a partir do nome.
            const campoFicheiro = dlg.querySelector('#pdf-ficheiro');
            const campoTitulo = dlg.querySelector('#pdf-titulo');
            campoFicheiro.addEventListener('change', () => {
                const ficheiro = campoFicheiro.files[0];
                if (ficheiro && !campoTitulo.value.trim()) campoTitulo.value = tituloSugerido(ficheiro.name);
            });
        }

        const visor = dialogo();
        if (visor && !visor.dataset.pdfBound) {
            visor.dataset.pdfBound = 'true';

            visor.addEventListener('click', (evento) => {
                if (evento.target.closest('#pdf-viewer-close') || evento.target === visor) fechar();
            });

            const abrirWorkspace = document.getElementById('pdf-workspace-open');
            const ficheirosWorkspace = document.getElementById('pdf-workspace-files');
            const seletorWorkspace = document.getElementById('pdf-workspace-picker');
            if (abrirWorkspace && ficheirosWorkspace) {
                abrirWorkspace.addEventListener('click', () => abrirSeletorWorkspace());
                ficheirosWorkspace.addEventListener('change', () => {
                    const files = [...ficheirosWorkspace.files];
                    ficheirosWorkspace.value = '';
                    if (files.length) seletorWorkspace?.close();
                    abrirFicheirosDirectos(files);
                });
            }
            if (seletorWorkspace) {
                seletorWorkspace.addEventListener('click', (evento) => {
                    if (evento.target === seletorWorkspace
                        || evento.target.closest('#pdf-picker-close')) {
                        seletorWorkspace.close();
                    }
                });
                document.getElementById('pdf-picker-search')?.addEventListener('input', () => {
                    desenharSeletorWorkspace();
                });
                document.getElementById('pdf-picker-list')?.addEventListener('change', (evento) => {
                    const checkbox = evento.target.closest('[data-pdf-picker-id]');
                    if (!checkbox) return;
                    if (checkbox.checked) pdfPickerSelected.add(checkbox.dataset.pdfPickerId);
                    else pdfPickerSelected.delete(checkbox.dataset.pdfPickerId);
                    atualizarBotaoSeletorWorkspace();
                });
                document.getElementById('pdf-picker-add')?.addEventListener('click', () => {
                    adicionarSelecionadosWorkspace();
                });
                document.getElementById('pdf-picker-files')?.addEventListener('click', () => {
                    ficheirosWorkspace?.click();
                });
            }

            const tabs = document.getElementById('pdf-workspace-tabs');
            if (tabs) {
                tabs.addEventListener('click', (evento) => {
                    const fecharTab = evento.target.closest('[data-pdf-tab-close]');
                    if (fecharTab) {
                        evento.stopPropagation();
                        fecharPdfNoWorkspace(fecharTab.dataset.pdfTabClose);
                        return;
                    }
                    const tab = evento.target.closest('[data-pdf-tab]');
                    if (!tab) return;
                    activePdfId = tab.dataset.pdfTab;
                    docAberto = openPdfs.get(activePdfId)?.doc || null;
                    desenharWorkspace();
                });
                tabs.addEventListener('dragstart', (evento) => {
                    const tab = evento.target.closest('[data-pdf-tab]');
                    if (tab) evento.dataTransfer.setData('text/pdf-id', tab.dataset.pdfTab);
                });
                tabs.addEventListener('dragover', (evento) => {
                    if (evento.target.closest('[data-pdf-tab]')) evento.preventDefault();
                });
                tabs.addEventListener('drop', (evento) => {
                    const destino = evento.target.closest('[data-pdf-tab]');
                    if (!destino) return;
                    evento.preventDefault();
                    reordenarAbertos(evento.dataTransfer.getData('text/pdf-id'), destino.dataset.pdfTab);
                });
            }

            const panels = document.getElementById('pdf-workspace-panels');
            if (panels) {
                panels.addEventListener('click', (evento) => {
                    const panel = evento.target.closest('[data-pdf-panel]');
                    if (!panel) return;
                    const id = panel.dataset.pdfPanel;
                    if (evento.target.closest('.pdf-panel-external')) {
                        abrirExternamente(id);
                        return;
                    }
                    if (activePdfId !== id) {
                        activePdfId = id;
                        docAberto = openPdfs.get(id)?.doc || null;
                        desenharWorkspace();
                    }
                    if (evento.target.closest('.pdf-page-prev')) alterarPagina(id, (openPdfs.get(id)?.page || 1) - 1);
                    else if (evento.target.closest('.pdf-page-next')) alterarPagina(id, (openPdfs.get(id)?.page || 1) + 1);
                    else if (evento.target.closest('.pdf-zoom-out')) alterarZoom(id, (openPdfs.get(id)?.zoom || 1) - .25);
                    else if (evento.target.closest('.pdf-zoom-in')) alterarZoom(id, (openPdfs.get(id)?.zoom || 1) + .25);
                    else if (evento.target.closest('.pdf-fit-width')) alterarZoom(id, 1);
                });
                panels.addEventListener('change', (evento) => {
                    const input = evento.target.closest('.pdf-panel-page');
                    if (!input) return;
                    const panel = input.closest('[data-pdf-panel]');
                    if (panel) alterarPagina(panel.dataset.pdfPanel, input.value);
                });
                panels.addEventListener('dragstart', (evento) => {
                    const header = evento.target.closest('.pdf-panel-header');
                    const panel = header?.closest('[data-pdf-panel]');
                    if (panel) evento.dataTransfer.setData('text/pdf-id', panel.dataset.pdfPanel);
                });
                panels.addEventListener('dragover', (evento) => {
                    if (evento.target.closest('[data-pdf-panel]')) evento.preventDefault();
                });
                panels.addEventListener('drop', (evento) => {
                    const destino = evento.target.closest('[data-pdf-panel]');
                    if (!destino) return;
                    evento.preventDefault();
                    reordenarAbertos(evento.dataTransfer.getData('text/pdf-id'), destino.dataset.pdfPanel);
                });
                panels.addEventListener('pointerdown', (evento) => {
                    const resizer = evento.target.closest('[data-pdf-resizer]');
                    if (!resizer) return;
                    const anterior = resizer.previousElementSibling;
                    const seguinte = resizer.nextElementSibling;
                    if (!anterior || !seguinte) return;
                    evento.preventDefault();
                    resizer.classList.add('is-dragging');
                    const largura = anterior.getBoundingClientRect().width;
                    const inicio = evento.clientX;
                    anterior.style.flex = `0 0 ${largura}px`;
                    seguinte.style.flex = '1 1 0';
                    const mover = (moveEvent) => {
                        const nova = Math.max(220, largura + moveEvent.clientX - inicio);
                        anterior.style.flex = `0 0 ${nova}px`;
                    };
                    const parar = () => {
                        resizer.classList.remove('is-dragging');
                        window.removeEventListener('pointermove', mover);
                        window.removeEventListener('pointerup', parar);
                    };
                    window.addEventListener('pointermove', mover);
                    window.addEventListener('pointerup', parar);
                });
            }

            const layoutSide = document.getElementById('pdf-layout-side');
            const layoutTabs = document.getElementById('pdf-layout-tabs');
            if (layoutSide) layoutSide.addEventListener('click', () => {
                workspaceLayout = 'side';
                desenharWorkspace();
            });
            if (layoutTabs) layoutTabs.addEventListener('click', () => {
                workspaceLayout = 'tabs';
                desenharWorkspace();
            });

            const menuButton = document.getElementById('pdf-viewer-menu-button');
            const menu = document.getElementById('pdf-viewer-menu');
            const toggleSync = document.getElementById('pdf-sync-navigation');
            const syncOption = document.getElementById('pdf-sync-option');
            const syncState = () => {
                if (syncOption) syncOption.setAttribute('aria-pressed', String(!!toggleSync?.checked));
            };
            if (toggleSync) toggleSync.addEventListener('change', syncState);
            syncState();
            if (menuButton && menu) {
                menuButton.addEventListener('click', () => {
                    const abrir = menu.classList.contains('hidden');
                    menu.classList.toggle('hidden', !abrir);
                    menuButton.setAttribute('aria-expanded', String(abrir));
                });
                menu.addEventListener('click', (evento) => {
                    if (evento.target.closest('button')) {
                        menu.classList.add('hidden');
                        menuButton.setAttribute('aria-expanded', 'false');
                    }
                });
                document.addEventListener('click', (evento) => {
                    if (!evento.target.closest('.pdf-viewer-menu-wrap')) {
                        menu.classList.add('hidden');
                        menuButton.setAttribute('aria-expanded', 'false');
                    }
                });
                document.addEventListener('keydown', (evento) => {
                    if (evento.key === 'Escape') {
                        if (!menu.classList.contains('hidden')) {
                            evento.preventDefault();
                            evento.stopPropagation();
                        }
                        menu.classList.add('hidden');
                        menuButton.setAttribute('aria-expanded', 'false');
                    }
                });
            }

            const botaoMax = document.getElementById('pdf-viewer-full');
            if (botaoMax) botaoMax.addEventListener('click', () => alternarMax());

            const botaoSeparador = document.getElementById('pdf-viewer-link');
            if (botaoSeparador) botaoSeparador.addEventListener('click', () => {
                if (docAberto) abrirExternamente(docAberto.id);
            });

            const escolhaAbertura = document.getElementById('pdf-open-choice');
            if (escolhaAbertura && !escolhaAbertura.dataset.pdfBound) {
                escolhaAbertura.dataset.pdfBound = 'true';
                escolhaAbertura.addEventListener('click', (evento) => {
                    if (evento.target === escolhaAbertura || evento.target.closest('#pdf-open-choice-close')) {
                        pdfOpenChoiceId = null;
                        escolhaAbertura.close();
                    }
                });
                escolhaAbertura.addEventListener('cancel', () => { pdfOpenChoiceId = null; });
                document.getElementById('pdf-open-in-app')?.addEventListener('click', () => {
                    const id = pdfOpenChoiceId;
                    pdfOpenChoiceId = null;
                    escolhaAbertura.close();
                    if (id) abrir(id);
                });
                document.getElementById('pdf-open-in-browser')?.addEventListener('click', () => {
                    const id = pdfOpenChoiceId;
                    pdfOpenChoiceId = null;
                    if (id) abrirExternamente(id);
                    escolhaAbertura.close();
                });
            }

            const botaoDescarregar = document.getElementById('pdf-viewer-download');
            if (botaoDescarregar) botaoDescarregar.addEventListener('click', () => {
                if (docAberto) descarregar(docAberto.id);
            });

            const botaoCitacao = document.getElementById('pdf-cite-quote');
            if (botaoCitacao) botaoCitacao.addEventListener('click', () => guardarCitacao('citacao'));
            const botaoResumo = document.getElementById('pdf-cite-summary');
            if (botaoResumo) botaoResumo.addEventListener('click', () => guardarCitacao('resumo'));

            // Depois de o PDF carregar, o foco salta para o iframe:
            // recupera-se o diálogo e passa-se a escutar as teclas lá dentro.
            frame().addEventListener('load', () => {
                ligarTeclasNoIframe();
                if (visor.open) focarVisor();
            });

            // Se o utilizador clicou dentro de um PDF remoto, ao voltar à
            // janela o foco ainda está no iframe; devolve-se ao diálogo.
            window.addEventListener('focus', () => {
                if (visor.open && document.activeElement === frame()) focarVisor();
            });

            // Esc primeiro sai do ecrã inteiro; só depois fecha.
            visor.addEventListener('cancel', (evento) => {
                if (!visor.classList.contains('pdf-viewer-max')) return;
                evento.preventDefault();
                aplicarMax(false);
                if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
            });

            visor.addEventListener('close', () => {
                aplicarMax(false);
                frame().src = 'about:blank';
                for (const state of openPdfs.values()) cancelarRenderizacaoPainel(state);
                openPdfs.clear();
                activePdfId = null;
                document.getElementById('pdf-viewer-menu')?.classList.add('hidden');
                document.getElementById('pdf-viewer-menu-button')?.setAttribute('aria-expanded', 'false');
                document.getElementById('pdf-workspace-tabs')?.replaceChildren();
                document.getElementById('pdf-workspace-panels')?.replaceChildren();
            });

            // Sair do ecrã inteiro com a tecla do sistema também reposiciona.
            document.addEventListener('fullscreenchange', () => {
                if (document.fullscreenElement !== visor) aplicarMax(false);
            });
        }

        if (!window.__pdfWorkspaceResizeBound) {
            window.__pdfWorkspaceResizeBound = true;
            let resizeTimer = null;
            window.addEventListener('resize', () => {
                clearTimeout(resizeTimer);
                resizeTimer = setTimeout(() => {
                    for (const id of openPdfs.keys()) {
                        renderizarPainelPdf(id).catch(() => mostrarErroPdf(id));
                    }
                }, 120);
            });
        }

        const adicionar = document.getElementById('pdf-add');
        if (adicionar && !adicionar.dataset.pdfBound) {
            adicionar.dataset.pdfBound = 'true';
            adicionar.addEventListener('click', () => abrirFormulario('ficheiro'));
        }
    }

    function campo() {
        const el = document.getElementById('pdf-search');
        if (el && el.value !== termos) {
            termos = normalizar(el.value);
            aplicar();
        }
    }

    let campoTimer = null;
    document.addEventListener('input', (evento) => {
        if (evento.target.id !== 'pdf-search') return;
        clearTimeout(campoTimer);
        campoTimer = setTimeout(campo, 90);
    });

    /* Atalhos do visualizador: Esc (sair do ecrã inteiro, depois fechar)
       e F (alternar ecrã inteiro).
       Vivem no documento e, quando possível, também dentro do próprio
       iframe: assim que o PDF carrega, o foco passa para lá e as teclas
       já não chegam ao <dialog>. */
    function tratarTecla(evento) {
        const visor = dialogo();
        if (!visor || !visor.open) return;
        if (evento.metaKey || evento.ctrlKey || evento.altKey) return;

        if (evento.key === 'Escape') {
            evento.preventDefault();

            if (visor.classList.contains('pdf-viewer-max')) {
                aplicarMax(false);
                if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
            } else {
                fechar();
            }
            return;
        }

        if (evento.key.toLowerCase() === 'f') {
            evento.preventDefault();
            alternarMax();
        }
    }

    /* PDFs do próprio browser (blob) são de origem igual, dá para escutar
       as teclas lá dentro. Um PDF remoto é de outra origem e fica de fora. */
    function ligarTeclasNoIframe() {
        const visor = dialogo();
        try {
            const doc = frame().contentDocument;
            if (!doc) return false;
            doc.addEventListener('keydown', tratarTecla);
            return true;
        } catch {
            return false;
        }
    }

    document.addEventListener('keydown', tratarTecla);

    function ligar() {
        libertarUrls();
        ligarOuvintes();
        desenhar();
        // O servidor pode ter feito wipe desde a última visita: repõe bytes.
        backfillFicheiros().catch(() => {});
    }

    function carregar() {
        docs = ordenar(ler().map(normalizarEntrada));
        ligar();
        puxarEspelho();
    }

    /* Pull de sync (Gist/conta) aplicado: relê a lista local e redesenha
       sem tocar nos URLs já abertos no visualizador. */
    function atualizarAposSync() {
        const assinatura = (lista) => lista
            .map((d) => [d.id, d.titulo, d.categoria, d.tipo, d.alvo, d.url, d.tamanho].join('|'))
            .sort()
            .join('~');
        const antes = assinatura(docs);
        docs = ordenar(ler().map(normalizarEntrada));
        if (antes !== assinatura(docs)) desenhar();
        // Mesmo com a lista igual, o servidor pode ter recuperado bytes.
        backfillFicheiros().catch(() => {});
    }

    /* O espelho pdfs.json manda quando existe (last-writer-wins, como as
       tarefas): é assim que os links e a lista chegam ao outro aparelho. */
    async function puxarEspelho() {
        try {
            if (!window.Vault) return;
            const r = await Vault.load(FICHEIRO_VAULT);
            if (!r || !r.ok || !r.existe) return;
            const lista = JSON.parse(r.content);
            if (!Array.isArray(lista)) return;
            const validos = ordenar(lista.filter((d) => d && d.id && d.titulo).map(normalizarEntrada));
            const antes = docs.map((d) => d.id).sort().join('|');
            const depois = validos.map((d) => d.id).sort().join('|');
            if (antes !== depois) {
                docs = validos;
                guardarLocais();
                desenhar();
            }
        } catch { /* espelho best-effort */ }
        backfillFicheiros();
    }

    /* Repõe no servidor os bytes que ele não tem (wipe do disco efémero
       ou servidor que nunca os recebeu): compara a lista leve do servidor
       com os blobs deste browser e sobe os que faltam. */
    async function backfillFicheiros() {
        const enviados = lerEnviados();
        let presentes = null;
        try {
            if (window.FicheirosIndisponivel) return;
            const resp = await fetch('/api/ficheiros', { cache: 'no-store', headers: window.ContaSync?.requestHeaders?.() || {} });
            if (resp.status === 503) { window.FicheirosIndisponivel = true; return; }
            const r = await resp.json().catch(() => null);
            if (r && r.ok && Array.isArray(r.ficheiros)) {
                presentes = new Set(r.ficheiros.map((f) => f && f.id).filter(Boolean));
            }
        } catch { /* sem lista: usa só o registo local */ }
        let mudou = false;
        for (const doc of docs) {
            if (doc.tipo !== 'ficheiro') continue;
            if (presentes ? presentes.has(doc.id) : enviados.has(doc.id)) {
                if (!enviados.has(doc.id)) {
                    enviados.add(doc.id);
                    mudou = true;
                }
                continue;
            }
            let blob = null;
            try {
                blob = await lerFicheiro(doc.id);
            } catch { blob = null; }
            if (!blob || blob.size > FICHEIROS_MAX_BYTES) continue;
            if (await enviarFicheiro(doc, blob)) {
                enviados.add(doc.id);
                mudou = true;
            }
        }
        if (mudou) guardarEnviados(enviados);
    }

    async function guardarNoComputador() {
        let guardados = 0;
        let indisponiveis = 0;
        const documentos = docs.filter((doc) => doc.tipo === 'ficheiro');
        for (const doc of documentos) {
            let blob = null;
            try { blob = await lerFicheiro(doc.id); } catch { /* tenta obter do servidor */ }
            if (!blob || !blob.size) {
                try {
                    const response = await fetch(`/api/ficheiros/${encodeURIComponent(doc.id)}`, {
                        headers: window.ContaSync?.requestHeaders?.() || {},
                    });
                    if (response.ok) {
                        blob = await response.blob();
                        if (blob.size) await guardarFicheiro(doc.id, blob);
                    }
                } catch { /* o PDF pode não estar neste browser/servidor */ }
            }
            if (!blob || !blob.size) { indisponiveis += 1; continue; }

            const nomeOriginal = String(doc.ficheiro || doc.titulo || 'documento.pdf')
                .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 140) || 'documento.pdf';
            const nomePdf = /\.pdf$/i.test(nomeOriginal) ? nomeOriginal : `${nomeOriginal}.pdf`;
            const resultado = await Vault.saveBlob(`${doc.id}-${nomePdf}`, blob, 'PDFs');
            if (resultado.ok) guardados += 1;
            else indisponiveis += 1;
        }
        return { guardados, indisponiveis, total: documentos.length };
    }

    return { carregar, ligar, docs: () => docs, abrir, apagar, guardarNoComputador };
})();
