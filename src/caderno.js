/* Galeria do Caderno: fotos das páginas do caderno físico.
   - Metadados em localStorage + sync (união por id + tombstones, como PDFs).
   - Bytes em IndexedDB + /api/ficheiros (ids `c_…`), com backfill que
     verifica a presença no servidor (cura após wipes).
   Cada foto liga-se a um dia + disciplina. */

window.Caderno = (() => {
    const CHAVE = 'study-journal-caderno';
    const BASE_IDB = 'study-journal-caderno';
    const LOJA_IDB = 'fotos';
    const CHAVE_ENVIADOS = 'study-journal-caderno-enviados';
    const CHAVE_APAGADOS = 'study-journal-caderno-apagados';
    const APAGADO_MS = 30 * 24 * 60 * 60 * 1000;
    const FICHEIROS_MAX_BYTES = 30 * 1024 * 1024;
    const LADO_MAX = 1280;

    let fotos = [];
    let filtroDisciplina = 'todas';
    let urls = new Map();
    let metadataBootstrapDone = false;
    let filtroPesquisa = '';
    let filtroData = '';
    let vistaCaderno = 'grid';
    let editorState = null;

    /* ── IndexedDB ──────────────────────────────────── */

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

    const guardarFoto = (id, blob) => comLoja('readwrite', (loja) => loja.put(blob, id));
    const lerFoto = (id) => comLoja('readonly', (loja) => loja.get(id));
    const apagarFoto = (id) => comLoja('readwrite', (loja) => loja.delete(id));

    /* ── Enviados + apagados ────────────────────────── */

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
        } catch { /* segue */ }
    };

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

    /* ── Compressão (fotos do telemóvel vêm enormes) ─── */

    function comprimir(file) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => {
                try {
                    const escala = Math.min(1, LADO_MAX / Math.max(img.width, img.height));
                    const w = Math.max(1, Math.round(img.width * escala));
                    const h = Math.max(1, Math.round(img.height * escala));
                    const canvas = document.createElement('canvas');
                    canvas.width = w;
                    canvas.height = h;
                    canvas.getContext('2d').drawImage(img, 0, 0, w, h);
                    resolve(canvas.toDataURL('image/jpeg', 0.82));
                } catch (e) {
                    reject(e);
                } finally {
                    URL.revokeObjectURL(url);
                }
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                reject(new Error('imagem'));
            };
            img.src = url;
        });
    }

    const dataURLParaBlob = async (dataURL) => {
        const resp = await fetch(dataURL);
        return resp.blob();
    };

    const blobParaBase64 = (blob) => new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(String(fr.result || '').split(',')[1] || '');
        fr.onerror = () => rej(fr.error);
        fr.readAsDataURL(blob);
    });

    async function enviarFoto(foto, blob) {
        if (!blob || blob.size > FICHEIROS_MAX_BYTES) return false;
        try {
            const dados = await blobParaBase64(blob);
            if (!dados) return false;
            const resp = await fetch('/api/ficheiros', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(window.ContaSync?.requestHeaders?.() || {}) },
                body: JSON.stringify({
                    id: foto.id,
                    nome: foto.titulo ? `${foto.titulo}.jpg` : 'foto.jpg',
                    tipo: blob.type || 'image/jpeg',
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

    async function buscarRemota(foto) {
        try {
            if (window.FicheirosIndisponivel) return null;
            const resp = await fetch(`/api/ficheiros/${encodeURIComponent(foto.id)}`, { headers: window.ContaSync?.requestHeaders?.() || {} });
            if (resp.status === 503) { window.FicheirosIndisponivel = true; return null; }
            if (!resp.ok) {
                if (resp.status === 404) {
                    const enviados = lerEnviados();
                    if (enviados.delete(foto.id)) guardarEnviados(enviados);
                }
                return null;
            }
            const blob = await resp.blob();
            if (!blob || !blob.size) return null;
            try {
                await guardarFoto(foto.id, blob);
            } catch { /* só leitura */ }
            const enviados = lerEnviados();
            enviados.add(foto.id);
            guardarEnviados(enviados);
            return blob;
        } catch {
            return null;
        }
    }

    async function apagarRemota(id) {
        try {
            await fetch(`/api/ficheiros/${encodeURIComponent(id)}`, { method: 'DELETE', headers: window.ContaSync?.requestHeaders?.() || {} });
        } catch { /* best-effort */ }
        const enviados = lerEnviados();
        if (enviados.delete(id)) guardarEnviados(enviados);
    }

    /* ── Metadados ──────────────────────────────────── */

    function ler() {
        try {
            const bruto = localStorage.getItem(CHAVE);
            const dados = bruto === null ? [] : JSON.parse(bruto);
            return Array.isArray(dados) ? dados.filter((d) => d && d.id) : [];
        } catch {
            return [];
        }
    }

    function guardar() {
        try {
            localStorage.setItem(CHAVE, JSON.stringify(fotos));
        } catch { /* segue */ }
        desenhar();
        if (typeof pushDebounced === 'function') pushDebounced();
    }

    function normalizarEntrada(bruta) {
        const dia = typeof bruta.dia === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(bruta.dia) ? bruta.dia : '';
        const data = typeof bruta.data === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(bruta.data) ? bruta.data : dia;
        return {
            id: String(bruta.id),
            titulo: String(bruta.titulo || 'Foto').trim() || 'Foto',
            dia,
            disciplina: String(bruta.disciplina || 'Geral').trim() || 'Geral',
            data,
            tamanho: Number(bruta.tamanho) || 0,
            observacoes: typeof bruta.observacoes === 'string' ? bruta.observacoes : '',
            topico: typeof bruta.topico === 'string' ? bruta.topico : '',
            originalId: typeof bruta.originalId === 'string' ? bruta.originalId : '',
            transcricao: typeof bruta.transcricao === 'string' ? bruta.transcricao : '',
            transcritoEm: Number(bruta.transcritoEm) || 0,
            transcritoPor: typeof bruta.transcritoPor === 'string' ? bruta.transcritoPor : '',
        };
    }

    const porId = (id) => fotos.find((f) => f.id === id);

    async function sincronizarMetadadosExistentes() {
        if (window.ContaSync) {
            const resultado = await window.ContaSync.push();
            if (!resultado || resultado.reason !== 'sem-conta') return;
        }
        if (window.GitHubSync && window.GitHubSync.configurado && window.GitHubSync.configurado()) {
            await window.GitHubSync.sync(true);
        }
    }

    async function urlDe(foto) {
        if (urls.has(foto.id)) return urls.get(foto.id);
        let blob = null;
        try {
            blob = await lerFoto(foto.id);
        } catch { blob = null; }
        if (!blob) blob = await buscarRemota(foto);
        const url = blob ? URL.createObjectURL(blob) : '';
        // Não guardar falhas como resultado definitivo: a foto pode ainda
        // estar a ser enviada pelo outro aparelho quando chegam os metadados.
        if (url) urls.set(foto.id, url);
        return url;
    }

    function libertarUrls() {
        for (const url of urls.values()) {
            if (url.startsWith('blob:')) URL.revokeObjectURL(url);
        }
        urls = new Map();
    }

    function carregarImagemBlob(blob) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(blob);
            const img = new Image();
            img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
            img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('imagem')); };
            img.src = url;
        });
    }

    function canvasParaBlob(canvas, quality = 0.92) {
        return new Promise((resolve, reject) => {
            canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('canvas')), 'image/jpeg', quality);
        });
    }

    function snapshotEditorCanvas() {
        if (!editorState) return;
        const canvas = document.getElementById('caderno-editor-canvas');
        if (!canvas) return;
        editorState.history = editorState.history.slice(0, editorState.historyIndex + 1);
        editorState.history.push(canvas.toDataURL('image/jpeg', 0.92));
        if (editorState.history.length > 20) editorState.history.shift();
        else editorState.historyIndex += 1;
        editorState.historyIndex = editorState.history.length - 1;
    }

    function restaurarSnapshot(snapshot) {
        const canvas = document.getElementById('caderno-editor-canvas');
        if (!canvas) return;
        const img = new Image();
        img.onload = () => {
            canvas.width = img.naturalWidth;
            canvas.height = img.naturalHeight;
            canvas.getContext('2d').drawImage(img, 0, 0);
        };
        img.src = snapshot;
    }

    function editorUndo() {
        if (!editorState || editorState.historyIndex <= 0) return;
        editorState.historyIndex -= 1;
        restaurarSnapshot(editorState.history[editorState.historyIndex]);
    }

    function editorRedo() {
        if (!editorState || editorState.historyIndex >= editorState.history.length - 1) return;
        editorState.historyIndex += 1;
        restaurarSnapshot(editorState.history[editorState.historyIndex]);
    }

    function aplicarAjustes() {
        if (!editorState) return;
        const canvas = document.getElementById('caderno-editor-canvas');
        if (!canvas || !editorState.originalCanvas) return;
        const ctx = canvas.getContext('2d');
        const original = editorState.originalCanvas;
        canvas.width = original.width;
        canvas.height = original.height;
        const brilho = document.getElementById('caderno-editor-brightness')?.value || 100;
        const contraste = document.getElementById('caderno-editor-contrast')?.value || 100;
        const saturacao = document.getElementById('caderno-editor-saturation')?.value || 100;
        const mode = editorState.mode || 'original';
        ctx.filter = `brightness(${brilho}%) contrast(${contraste}%) saturate(${saturacao}%)`;
        ctx.drawImage(original, 0, 0);
        ctx.filter = 'none';
        if (mode === 'document') {
            const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
            for (let i = 0; i < image.data.length; i += 4) {
                const gray = image.data[i] * 0.299 + image.data[i + 1] * 0.587 + image.data[i + 2] * 0.114;
                const boosted = gray > 165 ? 255 : gray < 70 ? 0 : 128 + (gray - 128) * 1.35;
                image.data[i] = image.data[i + 1] = image.data[i + 2] = Math.max(0, Math.min(255, boosted));
            }
            ctx.putImageData(image, 0, 0);
        } else if (mode === 'mono') {
            const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
            for (let i = 0; i < image.data.length; i += 4) {
                const gray = image.data[i] * 0.299 + image.data[i + 1] * 0.587 + image.data[i + 2] * 0.114;
                image.data[i] = image.data[i + 1] = image.data[i + 2] = gray;
            }
            ctx.putImageData(image, 0, 0);
        }
    }

    function rodarCanvasCanvas(direita) {
        if (!editorState) return;
        const canvas = document.getElementById('caderno-editor-canvas');
        if (!canvas) return;
        const source = document.createElement('canvas');
        source.width = canvas.width;
        source.height = canvas.height;
        source.getContext('2d').drawImage(canvas, 0, 0);
        canvas.width = source.height;
        canvas.height = source.width;
        const ctx = canvas.getContext('2d');
        ctx.translate(direita ? canvas.width : 0, direita ? 0 : canvas.height);
        ctx.rotate(direita ? Math.PI / 2 : -Math.PI / 2);
        ctx.drawImage(source, 0, 0);
        const adjusted = document.createElement('canvas');
        adjusted.width = canvas.width;
        adjusted.height = canvas.height;
        adjusted.getContext('2d').drawImage(canvas, 0, 0);
        snapshotEditorCanvas();
    }

    async function abrirEditorBlob(blob, options = {}) {
        const dlg = document.getElementById('caderno-editor');
        const canvas = document.getElementById('caderno-editor-canvas');
        if (!dlg || !canvas) return;
        try {
            const img = await carregarImagemBlob(blob);
            const maxSide = 1800;
            const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
            canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

            const original = document.createElement('canvas');
            original.width = canvas.width;
            original.height = canvas.height;
            original.getContext('2d').drawImage(canvas, 0, 0);

            editorState = {
                existing: options.foto || null,
                originalBlob: blob,
                originalCanvas: original,
                mode: 'original',
                zoom: 1,
                history: [canvas.toDataURL('image/jpeg', 0.92)],
                historyIndex: 0,
                drawing: false,
                tool: 'crop',
            };

            document.getElementById('caderno-editor-title').value = options.foto?.titulo || '';
            document.getElementById('caderno-editor-disciplina').value = options.foto?.disciplina || options.disciplina || 'Geral';
            document.getElementById('caderno-editor-date').value = options.foto?.dia || options.dia || hojeISO();
            document.getElementById('caderno-editor-observations').value = options.foto?.observacoes || '';
            document.getElementById('caderno-editor-brightness').value = 100;
            document.getElementById('caderno-editor-contrast').value = 100;
            document.getElementById('caderno-editor-saturation').value = 100;
            document.getElementById('caderno-editor-zoom-label').textContent = '100%';
            dlg.showModal();
        } catch {
            toast('Não foi possível abrir o editor.', 'error');
        }
    }

    async function abrirEditorFicheiro(file) {
        if (!file) return;
        const valid = file.type === 'image/jpeg' || file.type === 'image/png' || file.type === 'image/webp';
        if (!valid) {
            toast('Formato não suportado. Usa JPEG, PNG ou WebP.', 'warn');
            return;
        }
        await abrirEditorBlob(file, {
            dia: document.getElementById('caderno-dia')?.value || hojeISO(),
            disciplina: document.getElementById('caderno-disciplina')?.value || 'Geral',
        });
    }

    async function guardarEditor() {
        if (!editorState) return;
        const canvas = document.getElementById('caderno-editor-canvas');
        const saveButton = document.getElementById('caderno-editor-save');
        if (!canvas || !saveButton) return;
        saveButton.disabled = true;
        try {
            const blob = await canvasParaBlob(canvas, 0.92);
            if (!blob || !blob.size) throw new Error('blob');
            const titulo = document.getElementById('caderno-editor-title')?.value.trim();
            const disciplina = document.getElementById('caderno-editor-disciplina')?.value || 'Geral';
            const dia = document.getElementById('caderno-editor-date')?.value || hojeISO();
            const observacoes = document.getElementById('caderno-editor-observations')?.value.trim() || '';

            if (editorState.existing) {
                const foto = editorState.existing;
                if (!foto.originalId) {
                    foto.originalId = `${foto.id}_original`;
                    await guardarFoto(foto.originalId, editorState.originalBlob).catch(() => {});
                    await enviarFoto({ ...foto, id: foto.originalId, titulo: `${foto.titulo} (original)` }, editorState.originalBlob).catch(() => {});
                }
                await guardarFoto(foto.id, blob);
                foto.titulo = titulo || foto.titulo;
                foto.disciplina = disciplina;
                foto.dia = dia;
                foto.data = dia;
                foto.observacoes = observacoes;
                foto.tamanho = blob.size;
                foto.originalId = foto.originalId || '';
                const oldUrl = urls.get(foto.id);
                if (oldUrl && oldUrl.startsWith('blob:')) URL.revokeObjectURL(oldUrl);
                urls.delete(foto.id);
                const enviados = lerEnviados();
                enviados.delete(foto.id);
                guardarEnviados(enviados);
                await enviarFoto(foto, blob);
                guardar();
                toast('Fotografia atualizada.', 'success');
            } else {
                const id = novoId();
                await guardarFoto(id, blob);
                const jaNoDia = fotos.filter((f) => f.dia === dia).length;
                const entrada = {
                    id,
                    titulo: titulo || `Foto ${dia} (${jaNoDia + 1})`,
                    dia,
                    disciplina,
                    data: dia,
                    tamanho: blob.size,
                    observacoes,
                    topico: '',
                    originalId: '',
                    transcricao: '',
                    transcritoEm: 0,
                    transcritoPor: '',
                };
                fotos.push(entrada);
                enviarFoto(entrada, blob).catch(() => {});
                guardar();
                toast('Fotografia guardada no caderno.', 'success');
            }
            document.getElementById('caderno-editor')?.close();
            editorState = null;
        } catch {
            toast('Não foi possível guardar a fotografia.', 'error');
        } finally {
            saveButton.disabled = false;
        }
    }

    /* ── Cartões ────────────────────────────────────── */

    const normalizar = (t) => String(t).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

    function dataLegivel(iso) {
        if (!iso) return 'Sem dia';
        const d = new Date(`${iso}T00:00:00`);
        if (Number.isNaN(d.getTime())) return 'Sem dia';
        return d.toLocaleDateString('pt-PT', { day: '2-digit', month: 'short', year: 'numeric' });
    }

    function tamanhoLegivel(bytes) {
        const b = Number(bytes) || 0;
        if (b < 1024) return `${b} B`;
        if (b < 1024 * 1024) return `${Math.round(b / 1024)} KB`;
        return `${(b / (1024 * 1024)).toFixed(1).replace('.', ',')} MB`;
    }

    function montarCard(foto) {
        const li = document.createElement('li');
        li.className = 'pdf-card';

        const previa = document.createElement('div');
        previa.className = 'pdf-card-preview';
        previa.style.minHeight = '10rem';
        previa.style.display = 'grid';
        previa.style.placeItems = 'center';
        const img = document.createElement('img');
        img.dataset.fotoId = foto.id;
        img.alt = foto.titulo;
        img.className = 'h-40 w-full rounded-lg object-cover';
        img.loading = 'lazy';
        previa.append(img);

        const corpo = document.createElement('div');
        corpo.className = 'pdf-card-body';

        const titulo = document.createElement('p');
        titulo.className = 'pdf-card-title';
        titulo.title = foto.titulo;
        titulo.textContent = foto.titulo;
        corpo.append(titulo);

        const meta = document.createElement('div');
        meta.className = 'pdf-card-meta';
        const dia = document.createElement('time');
        if (foto.dia) dia.dateTime = foto.dia;
        dia.textContent = dataLegivel(foto.dia);
        meta.append(dia);
        if (foto.tamanho) {
            const tam = document.createElement('span');
            tam.textContent = `· ${tamanhoLegivel(foto.tamanho)}`;
            meta.append(tam);
        }
        if (foto.disciplina) {
            const cat = document.createElement('span');
            cat.className = 'pdf-card-category';
            cat.textContent = foto.disciplina;
            meta.append(cat);
        }
        corpo.append(meta);

        const accoes = document.createElement('div');
        accoes.className = 'pdf-card-actions';

        const ver = document.createElement('button');
        ver.type = 'button';
        ver.className = 'pdf-action pdf-action-primary';
        ver.dataset.cadernoOpen = foto.id;
        ver.append(icone('i-eye'), textoBotao('Ver'));

        const editar = document.createElement('button');
        editar.type = 'button';
        editar.className = 'pdf-action pdf-action-secondary';
        editar.dataset.cadernoEdit = foto.id;
        editar.append(icone('i-pencil'), textoBotao('Editar'));

        const baixar = document.createElement('a');
        baixar.className = 'pdf-action pdf-action-secondary';
        baixar.dataset.cadernoDownload = foto.id;
        baixar.href = '#';
        baixar.download = `${foto.titulo}.jpg`;
        baixar.append(icone('i-download'), textoBotao('Descarregar'));

        const remover = document.createElement('button');
        remover.type = 'button';
        remover.className = 'pdf-action pdf-action-danger';
        remover.dataset.cadernoRemove = foto.id;
        remover.title = `Remover: ${foto.titulo}`;
        remover.setAttribute('aria-label', `Remover foto: ${foto.titulo}`);
        remover.append(icone('i-trash'));

        const rodar = document.createElement('button');
        rodar.type = 'button';
        rodar.className = 'pdf-action pdf-action-secondary';
        rodar.dataset.cadernoRodar = foto.id;
        rodar.title = 'Rodar a imagem 90°';
        rodar.setAttribute('aria-label', `Rodar foto: ${foto.titulo}`);
        rodar.append(icone('i-rotate'), textoBotao('Rodar'));

        accoes.append(ver, editar, baixar, rodar, remover);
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

    async function hidratarMiniaturas(raiz) {
        const imgs = [...raiz.querySelectorAll('img[data-foto-id]')];
        for (const el of imgs) {
            const foto = porId(el.dataset.fotoId);
            if (!foto) continue;
            const url = await urlDe(foto);
            if (!url || !el.isConnected) continue;
            el.src = url;
        }
    }

    /* ── Filtros e desenho ──────────────────────────── */

    function disciplinas() {
        const mapa = new Map();
        for (const f of fotos) {
            if (!f.disciplina) continue;
            const chave = normalizar(f.disciplina);
            if (!mapa.has(chave)) mapa.set(chave, f.disciplina);
        }
        return [...mapa.entries()].sort((a, b) => a[1].localeCompare(b[1], 'pt'));
    }

    function desenhar() {
        const searchEl = document.getElementById('caderno-search');
        if (searchEl && !searchEl.dataset.cadernoBound) {
            searchEl.dataset.cadernoBound = '1';
            searchEl.addEventListener('input', () => { filtroPesquisa = searchEl.value.trim(); desenhar(); });
        }
        const discFilter = document.getElementById('caderno-disciplina');
        if (discFilter && !discFilter.dataset.cadernoFilterBound) {
            discFilter.dataset.cadernoFilterBound = '1';
            discFilter.addEventListener('change', () => {
                filtroDisciplina = discFilter.value === 'todas' ? 'todas' : normalizar(discFilter.value);
                desenhar();
            });
        }
        const diaFilter = document.getElementById('caderno-dia');
        if (diaFilter && !diaFilter.dataset.cadernoFilterBound) {
            diaFilter.dataset.cadernoFilterBound = '1';
            diaFilter.addEventListener('change', () => { filtroData = diaFilter.value || ''; desenhar(); });
        }
        document.querySelectorAll('[data-caderno-view]').forEach((button) => {
            if (button.dataset.cadernoViewBound) return;
            button.dataset.cadernoViewBound = '1';
            button.addEventListener('click', () => {
                vistaCaderno = button.dataset.cadernoView;
                document.querySelectorAll('[data-caderno-view]').forEach((b) => {
                    b.classList.toggle('is-active', b === button);
                    b.setAttribute('aria-pressed', String(b === button));
                });
                desenhar();
            });
        });

        const grelha = document.getElementById('caderno-grid');
        if (!grelha) return;
        const filtradas = fotos.filter((f) => {
            if (filtroDisciplina !== 'todas' && normalizar(f.disciplina) !== filtroDisciplina) return false;
            if (filtroPesquisa && !normalizar(`${f.titulo} ${f.disciplina} ${f.observacoes || ''}`).includes(normalizar(filtroPesquisa))) return false;
            if (filtroData && f.dia !== filtroData) return false;
            return true;
        });
        grelha.classList.toggle('caderno-grid-list', vistaCaderno === 'list');
        grelha.replaceChildren(...filtradas.map(montarCard));
        hidratarMiniaturas(grelha).catch(() => {});

        const contagem = document.getElementById('caderno-count');
        if (contagem) contagem.textContent = `${fotos.length} ${fotos.length === 1 ? 'foto' : 'fotos'}`;
        const discCount = document.getElementById('caderno-disc-count');
        if (discCount) {
            const used = new Set(fotos.map((f) => normalizar(f.disciplina)).filter(Boolean));
            discCount.textContent = `${used.size} ${used.size === 1 ? 'disciplina' : 'disciplinas'}`;
        }

        const vazio = document.getElementById('caderno-empty');
        if (vazio) vazio.hidden = fotos.length > 0;

        const filtros = document.getElementById('caderno-filters');
        if (filtros) {
            if (filtroDisciplina !== 'todas' && !disciplinas().some(([chave]) => chave === filtroDisciplina)) {
                filtroDisciplina = 'todas';
            }
            filtros.replaceChildren(
                botaoFiltro('todas', 'Todas'),
                ...disciplinas().map(([chave, nome]) => botaoFiltro(chave, nome)),
            );
        }

        const stats = document.getElementById('caderno-stats');
        if (stats) {
            stats.replaceChildren();
            if (fotos.length > 0) {
                const totalBytes = fotos.reduce((a, f) => a + (Number(f.tamanho) || 0), 0);
                [`${filtradas.length} a mostrar`, tamanhoLegivel(totalBytes)]
                    .forEach((t, i) => {
                        const s = document.createElement('span');
                        s.textContent = t;
                        if (i === 0) s.className = 'font-medium text-muted';
                        stats.append(s);
                    });
            }
        }
        const estado = document.getElementById('caderno-status');
        if (estado) estado.textContent = fotos.length > 0 ? '' : '';
    }

    function botaoFiltro(chave, nome) {
        const botao = document.createElement('button');
        botao.type = 'button';
        botao.className = 'pdf-filter';
        botao.textContent = nome;
        botao.setAttribute('aria-pressed', String(chave === filtroDisciplina));
        botao.addEventListener('click', () => {
            filtroDisciplina = chave;
            desenhar();
        });
        return botao;
    }

    /* ── Visualizador ───────────────────────────────── */

    const dialogo = () => document.getElementById('caderno-viewer');

    async function abrir(id) {
        const foto = porId(id);
        if (!foto) return;
        const url = await urlDe(foto);
        if (!url) {
            toast('Esta foto ainda só existe no outro aparelho.', 'error');
            return;
        }
        document.getElementById('caderno-viewer-title').textContent = foto.titulo;
        const img = document.getElementById('caderno-viewer-img');
        img.src = url;
        img.alt = foto.titulo;
        const dl = document.getElementById('caderno-viewer-download');
        dl.href = url;
        dl.download = `${foto.titulo}.jpg`;
        dialogo().showModal();
    }

    function fechar() {
        const dlg = dialogo();
        if (!dlg) return;
        if (dlg.open) dlg.close();
        const img = document.getElementById('caderno-viewer-img');
        if (img) img.removeAttribute('src');
    }

    async function descarregar(id) {
        const foto = porId(id);
        if (!foto) return;
        const url = await urlDe(foto);
        if (!url) {
            toast('Esta foto ainda só existe no outro aparelho.', 'error');
            return;
        }
        const a = document.createElement('a');
        a.href = url;
        a.download = `${foto.titulo}.jpg`;
        document.body.append(a);
        a.click();
        a.remove();
    }

    function rodarBlob(blob) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(blob);
            const img = new Image();
            img.onload = () => {
                try {
                    const canvas = document.createElement('canvas');
                    canvas.width = img.height;
                    canvas.height = img.width;
                    const ctx = canvas.getContext('2d');
                    ctx.translate(canvas.width / 2, canvas.height / 2);
                    ctx.rotate(Math.PI / 2);
                    ctx.drawImage(img, -img.width / 2, -img.height / 2);
                    canvas.toBlob((out) => {
                        if (!out) {
                            reject(new Error('rodar'));
                            return;
                        }
                        resolve(out);
                    }, 'image/jpeg', 0.92);
                } catch (e) {
                    reject(e);
                } finally {
                    URL.revokeObjectURL(url);
                }
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                reject(new Error('imagem'));
            };
            img.src = url;
        });
    }

    /* Roda a foto 90° no sentido horário e guarda o resultado. */
    async function rodar(id, botao) {
        const foto = porId(id);
        if (!foto) return;
        if (botao) {
            botao.disabled = true;
            botao.classList.add('opacity-50');
        }
        try {
            let blob = null;
            try {
                blob = await lerFoto(id);
            } catch { blob = null; }
            if (!blob) blob = await buscarRemota(foto);
            if (!blob) {
                toast('Esta foto ainda só existe no outro aparelho.', 'error');
                return;
            }

            const rodado = await rodarBlob(blob);
            try {
                await guardarFoto(id, rodado);
            } catch {
                toast('Não foi possível guardar a foto rodada.', 'error');
                return;
            }

            foto.tamanho = rodado.size;
            const urlAntiga = urls.get(id);
            if (urlAntiga && urlAntiga.startsWith('blob:')) URL.revokeObjectURL(urlAntiga);
            urls.set(id, URL.createObjectURL(rodado));

            const enviados = lerEnviados();
            if (enviados.delete(id)) guardarEnviados(enviados);

            guardar();
            toast('Imagem rodada.', 'success');

            enviarFoto(foto, rodado).then((ok) => {
                if (!ok) return;
                const atuais = lerEnviados();
                atuais.add(id);
                guardarEnviados(atuais);
            }).catch(() => {});
        } catch {
            toast('Não foi possível rodar a imagem.', 'error');
        } finally {
            if (botao) {
                botao.disabled = false;
                botao.classList.remove('opacity-50');
            }
        }
    }

    async function apagar(id) {
        const foto = porId(id);
        if (!foto) return;
        if (!confirm(`Remover “${foto.titulo}” do caderno?`)) return;
        const url = urls.get(id);
        if (url && url.startsWith('blob:')) URL.revokeObjectURL(url);
        urls.delete(id);
        try {
            await apagarFoto(id);
        } catch { /* segue */ }
        await apagarRemota(id);
        registarApagados([id]);
        fotos = fotos.filter((f) => f.id !== id);
        guardar();
        toast(`“${foto.titulo}” removida.`, 'success');
    }

    /* ── Adicionar ──────────────────────────────────── */

    const hojeISO = () => {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    const novoId = () => `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

    async function adicionarFicheiros(files) {
        const diaEl = document.getElementById('caderno-dia');
        const discEl = document.getElementById('caderno-disciplina');
        const dia = diaEl && /^\d{4}-\d{2}-\d{2}$/.test(diaEl.value) ? diaEl.value : hojeISO();
        const disciplina = discEl ? discEl.value : 'Geral';
        const validos = [...files].filter((f) => (f.type && f.type.startsWith('image/')) || /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name || ''));
        if (!validos.length) {
            toast('Escolhe pelo menos uma imagem.', 'warn');
            return;
        }
        let n = 0;
        for (const file of validos) {
            try {
                const dataURL = await comprimir(file);
                const blob = await dataURLParaBlob(dataURL);
                if (!blob || !blob.size) continue;
                const id = novoId();
                try {
                    await guardarFoto(id, blob);
                } catch {
                    toast('Não foi possível guardar a foto no browser.', 'error');
                    continue;
                }
                const jaNoDia = fotos.filter((f) => f.dia === dia).length;
                const entrada = {
                    id,
                    titulo: `Foto ${dia} (${jaNoDia + 1})`,
                    dia,
                    disciplina,
                    data: hojeISO(),
                    tamanho: blob.size,
                    transcricao: '',
                    transcritoEm: 0,
                    transcritoPor: '',
                };
                enviarFoto(entrada, blob).then((ok) => {
                    if (!ok) return;
                    const enviados = lerEnviados();
                    enviados.add(id);
                    guardarEnviados(enviados);
                }).catch(() => {});
                fotos.push(entrada);
                n += 1;
            } catch {
                toast(`Não foi possível ler “${file.name || 'imagem'}” (HEIC de iPhone pode falhar: passa a JPEG).`, 'error');
            }
        }
        fotos.sort((a, b) => (a.dia < b.dia ? 1 : a.dia > b.dia ? -1 : a.titulo.localeCompare(b.titulo, 'pt')));
        guardar();
        if (n > 0) toast(n === 1 ? 'Foto adicionada ao caderno.' : `${n} fotos adicionadas ao caderno.`, 'success');
    }

    /* ── Eventos ────────────────────────────────────── */

    function ligar() {
        const diaEl = document.getElementById('caderno-dia');
        if (diaEl && !diaEl.value) diaEl.value = hojeISO();

        const addBtn = document.getElementById('caderno-add');
        const fileEl = document.getElementById('caderno-ficheiro');
        const cameraEl = document.getElementById('caderno-camera');
        const cameraBtn = document.getElementById('caderno-camera-open');
        const galleryBtn = document.getElementById('caderno-gallery-open');
        const addMenu = document.getElementById('caderno-add-menu');
        if (addBtn && fileEl && cameraEl && !addBtn.dataset.cadernoBound) {
            addBtn.dataset.cadernoBound = '1';
            const fecharMenu = () => { if (addMenu) addMenu.open = false; };
            addBtn.addEventListener('click', (event) => {
                event.preventDefault();
                if (addMenu) addMenu.open = !addMenu.open;
            });
            cameraBtn?.addEventListener('click', () => {
                fecharMenu();
                cameraEl.click();
            });
            galleryBtn?.addEventListener('click', () => {
                fecharMenu();
                fileEl.click();
            });
            const processarImagens = (input) => {
                if (!input.files || !input.files.length) return;
                const files = [...input.files];
                if (files.length === 1) abrirEditorFicheiro(files[0]).catch(() => {});
                else {
                    let index = 0;
                    const importarSequencia = async () => {
                        if (index >= files.length) return;
                        await abrirEditorBlob(files[index], {
                            dia: diaEl?.value || hojeISO(),
                            disciplina: document.getElementById('caderno-disciplina')?.value === 'todas'
                                ? 'Geral'
                                : document.getElementById('caderno-disciplina')?.value || 'Geral',
                        });
                        index += 1;
                    };
                    importarSequencia();
                }
                input.value = '';
            };
            cameraEl.addEventListener('change', () => processarImagens(cameraEl));
            fileEl.addEventListener('change', () => {
                if (fileEl.files && fileEl.files.length) {
                    processarImagens(fileEl);
                }
                fileEl.value = '';
            });
        }

        const grelha = document.getElementById('caderno-grid');
        if (grelha && !grelha.dataset.cadernoBound) {
            grelha.dataset.cadernoBound = 'true';
            grelha.addEventListener('click', async (evento) => {
                const abrirBotao = evento.target.closest('[data-caderno-open]');
                const editarBotao = evento.target.closest('[data-caderno-edit]');
                const removerBotao = evento.target.closest('[data-caderno-remove]');
                const rodarBotao = evento.target.closest('[data-caderno-rodar]');
                if (abrirBotao) abrir(abrirBotao.dataset.cadernoOpen);
                else if (editarBotao) {
                    const foto = porId(editarBotao.dataset.cadernoEdit);
                    if (!foto) return;
                    let blob = await lerFoto(foto.id).catch(() => null);
                    if (!blob) blob = await buscarRemota(foto);
                    if (blob) await abrirEditorBlob(blob, { foto });
                    else toast('Não foi possível carregar esta fotografia.', 'error');
                }
                else if (removerBotao) apagar(removerBotao.dataset.cadernoRemove);
                else if (rodarBotao) rodar(rodarBotao.dataset.cadernoRodar, rodarBotao);
            });
            grelha.addEventListener('click', (evento) => {
                const link = evento.target.closest('[data-caderno-download]');
                if (!link) return;
                evento.preventDefault();
                descarregar(link.dataset.cadernoDownload);
            });
            grelha.addEventListener('dragover', (evento) => { evento.preventDefault(); grelha.classList.add('is-dragover'); });
            grelha.addEventListener('dragleave', () => grelha.classList.remove('is-dragover'));
            grelha.addEventListener('drop', (evento) => {
                evento.preventDefault();
                grelha.classList.remove('is-dragover');
                const files = [...(evento.dataTransfer?.files || [])].filter((file) => /^image\/(jpeg|png|webp)$/i.test(file.type));
                if (!files.length) { toast('Arrasta JPEG, PNG ou WebP.', 'warn'); return; }
                if (files.length === 1) abrirEditorFicheiro(files[0]).catch(() => {});
                else files.forEach((file) => abrirEditorFicheiro(file).catch(() => {}));
            });
        }

        const visor = dialogo();
        if (visor && !visor.dataset.cadernoBound) {
            visor.dataset.cadernoBound = 'true';
            visor.addEventListener('click', (evento) => {
                if (evento.target.closest('#caderno-viewer-close') || evento.target === visor) fechar();
            });
        }

        const editorDlg = document.getElementById('caderno-editor');
        if (editorDlg && !editorDlg.dataset.cadernoBound) {
            editorDlg.dataset.cadernoBound = '1';
            document.getElementById('caderno-editor-close')?.addEventListener('click', () => { editorState = null; editorDlg.close(); });
            document.getElementById('caderno-editor-cancel')?.addEventListener('click', () => { editorState = null; editorDlg.close(); });
            document.getElementById('caderno-editor-save')?.addEventListener('click', guardarEditor);
            document.getElementById('caderno-editor-left')?.addEventListener('click', () => rodarCanvasCanvas(false));
            document.getElementById('caderno-editor-right')?.addEventListener('click', () => rodarCanvasCanvas(true));
            document.getElementById('caderno-editor-undo')?.addEventListener('click', editorUndo);
            document.getElementById('caderno-editor-redo')?.addEventListener('click', editorRedo);
            document.getElementById('caderno-editor-zoom-in')?.addEventListener('click', () => {
                if (!editorState) return;
                editorState.zoom = Math.min(2.5, (editorState.zoom || 1) + 0.25);
                const canvas = document.getElementById('caderno-editor-canvas');
                if (canvas) canvas.style.width = `${editorState.zoom * 100}%`;
                document.getElementById('caderno-editor-zoom-label').textContent = `${Math.round(editorState.zoom * 100)}%`;
            });
            document.getElementById('caderno-editor-zoom-out')?.addEventListener('click', () => {
                if (!editorState) return;
                editorState.zoom = Math.max(0.5, (editorState.zoom || 1) - 0.25);
                const canvas = document.getElementById('caderno-editor-canvas');
                if (canvas) canvas.style.width = `${editorState.zoom * 100}%`;
                document.getElementById('caderno-editor-zoom-label').textContent = `${Math.round(editorState.zoom * 100)}%`;
            });
            document.getElementById('caderno-editor-reset')?.addEventListener('click', () => {
                if (!editorState) return;
                const canvas = document.getElementById('caderno-editor-canvas');
                canvas.width = editorState.originalCanvas.width;
                canvas.height = editorState.originalCanvas.height;
                canvas.getContext('2d').drawImage(editorState.originalCanvas, 0, 0);
                document.getElementById('caderno-editor-brightness').value = 100;
                document.getElementById('caderno-editor-contrast').value = 100;
                document.getElementById('caderno-editor-saturation').value = 100;
                snapshotEditorCanvas();
            });
            ['caderno-editor-brightness', 'caderno-editor-contrast', 'caderno-editor-saturation'].forEach((id) => {
                document.getElementById(id)?.addEventListener('change', () => { aplicarAjustes(); snapshotEditorCanvas(); });
            });
            document.querySelectorAll('[data-caderno-mode]').forEach((button) => button.addEventListener('click', () => {
                if (!editorState) return;
                editorState.mode = button.dataset.cadernoMode;
                document.querySelectorAll('[data-caderno-mode]').forEach((b) => b.classList.toggle('is-active', b === button));
                aplicarAjustes();
                snapshotEditorCanvas();
            }));
            document.querySelectorAll('[data-caderno-tool]').forEach((button) => button.addEventListener('click', () => {
                if (!editorState) return;
                editorState.tool = button.dataset.cadernoTool;
                document.querySelectorAll('[data-caderno-tool]').forEach((b) => b.classList.toggle('is-active', b === button));
            }));
            const canvas = document.getElementById('caderno-editor-canvas');
            let drawing = false;
            let cropStart = null;
            canvas?.addEventListener('pointerdown', (event) => {
                if (!editorState) return;
                const rect = canvas.getBoundingClientRect();
                const x = (event.clientX - rect.left) * (canvas.width / rect.width);
                const y = (event.clientY - rect.top) * (canvas.height / rect.height);
                if (['draw', 'highlight'].includes(editorState.tool)) {
                    drawing = true;
                    canvas.setPointerCapture?.(event.pointerId);
                } else if (editorState.tool === 'crop') {
                    cropStart = { x, y };
                    canvas.setPointerCapture?.(event.pointerId);
                } else if (editorState.tool === 'text') {
                    const note = window.prompt('Texto da nota');
                    if (note) {
                        const ctx = canvas.getContext('2d');
                        ctx.fillStyle = '#8585f5';
                        ctx.font = `${Math.max(18, Math.round(canvas.width / 38))}px Inter, sans-serif`;
                        ctx.fillText(note.slice(0, 80), x, y);
                        snapshotEditorCanvas();
                    }
                }
            });
            canvas?.addEventListener('pointermove', (event) => {
                if (!drawing || !editorState) return;
                const rect = canvas.getBoundingCanvasRect?.() || canvas.getBoundingClientRect();
                const x = (event.clientX - rect.left) * (canvas.width / rect.width);
                const y = (event.clientY - rect.top) * (canvas.height / rect.height);
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = editorState.tool === 'highlight' ? 'rgba(255, 220, 90, 0.28)' : '#8585f5';
                ctx.beginPath();
                ctx.arc(x, y, editorState.tool === 'highlight' ? 8 : 3, 0, Math.PI * 2);
                ctx.fill();
            });
            canvas?.addEventListener('pointerup', (event) => {
                if (drawing) snapshotEditorCanvas();
                drawing = false;
                if (cropStart && editorState?.tool === 'crop') {
                    const rect = canvas.getBoundingClientRect();
                    const endX = (event.clientX - rect.left) * (canvas.width / rect.width);
                    const endY = (event.clientY - rect.top) * (canvas.height / rect.height);
                    const x = Math.max(0, Math.min(cropStart.x, endX));
                    const y = Math.max(0, Math.min(cropStart.y, endY));
                    const width = Math.abs(endX - cropStart.x);
                    const height = Math.abs(endY - cropStart.y);
                    if (width > 20 && height > 20) {
                        const cropped = document.createElement('canvas');
                        cropped.width = Math.round(width);
                        cropped.height = Math.round(height);
                        cropped.getContext('2d').drawImage(canvas, x, y, width, height, 0, 0, cropped.width, cropped.height);
                        canvas.width = cropped.width;
                        canvas.height = cropped.height;
                        canvas.getContext('2d').drawImage(cropped, 0, 0);
                        snapshotEditorCanvas();
                    }
                    cropStart = null;
                }
            });
        }

        desenhar();
    }

    function carregar() {
        fotos = ler().map(normalizarEntrada).sort((a, b) => (
            a.dia < b.dia ? 1 : a.dia > b.dia ? -1 : a.titulo.localeCompare(b.titulo, 'pt')
        ));
        // Migra metadados que já existiam neste aparelho para a sincronização
        // entre dispositivos, mesmo que não haja uma edição nova do Caderno.
        if (!metadataBootstrapDone) {
            metadataBootstrapDone = true;
            if (fotos.length) setTimeout(() => sincronizarMetadadosExistentes().catch(() => {}), 6000);
        }
        ligar();
        backfill();
    }

    /* Repõe no servidor as fotos que ele não tem (cura após wipe). */
    async function backfill() {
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
        } catch { /* sem lista: usa só o registo */ }
        let mudou = false;
        for (const foto of fotos) {
            if (presentes ? presentes.has(foto.id) : enviados.has(foto.id)) {
                if (!enviados.has(foto.id)) {
                    enviados.add(foto.id);
                    mudou = true;
                }
                continue;
            }
            let blob = null;
            try {
                blob = await lerFoto(foto.id);
            } catch { blob = null; }
            if (!blob || blob.size > FICHEIROS_MAX_BYTES) continue;
            if (await enviarFoto(foto, blob)) {
                enviados.add(foto.id);
                mudou = true;
            }
        }
        if (mudou) guardarEnviados(enviados);
    }

    return { carregar, ligar, listar: () => fotos, abrir, apagar, editar: async (id) => {
        const foto = porId(id);
        if (!foto) return;
        let blob = await lerFoto(foto.id).catch(() => null);
        if (!blob) blob = await buscarRemota(foto);
        if (blob) await abrirEditorBlob(blob, { foto });
        else toast('Não foi possível carregar esta fotografia.', 'error');
    } };
})();
