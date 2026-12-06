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

    let fotos = [];
    let filtroDisciplina = 'todas';
    let urls = new Map();
    let metadataBootstrapDone = false;
    let fotosVisiveis = [];
    let filtroPesquisa = '';
    let filtroData = '';
    let vistaCaderno = 'grid';
    let editorState = null;
    let filaImportacao = [];
    let editorOpening = false;
    let fotoVisualizada = '';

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
            const extensao = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg';
            const resp = await fetch('/api/ficheiros', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(window.ContaSync?.requestHeaders?.() || {}) },
                body: JSON.stringify({
                    id: foto.id,
                    nome: foto.titulo ? `${foto.titulo}.${extensao}` : `foto.${extensao}`,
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
        fotos.sort((a, b) => (
            a.dia < b.dia ? 1 : a.dia > b.dia ? -1 : a.titulo.localeCompare(b.titulo, 'pt')
        ));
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

    async function criarMiniatura(blob) {
        const img = await carregarImagemBlob(blob);
        const escala = Math.min(1, 480 / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * escala));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * escala));
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        return canvasParaBlob(canvas, 0.72);
    }

    async function urlMiniatura(foto) {
        const thumbId = `${foto.id}_thumb`;
        if (urls.has(thumbId)) return urls.get(thumbId);
        let thumb = await lerFoto(thumbId).catch(() => null);
        if (!thumb) thumb = await buscarRemota({ ...foto, id: thumbId });
        if (!thumb) {
            const source = await lerFoto(foto.id).catch(() => null) || await buscarRemota(foto);
            if (!source) return '';
            thumb = await criarMiniatura(source);
            await guardarFoto(thumbId, thumb);
            enviarFoto({ ...foto, id: thumbId, titulo: `${foto.titulo} (miniatura)` }, thumb).then((ok) => {
                if (!ok) return;
                const enviados = lerEnviados();
                enviados.add(thumbId);
                guardarEnviados(enviados);
            }).catch(() => {});
        }
        const url = URL.createObjectURL(thumb);
        urls.set(thumbId, url);
        return url;
    }

    async function atualizarMiniatura(foto, source) {
        const thumbId = `${foto.id}_thumb`;
        try {
            const thumb = await criarMiniatura(source);
            await guardarFoto(thumbId, thumb);
            const oldUrl = urls.get(thumbId);
            if (oldUrl?.startsWith('blob:')) URL.revokeObjectURL(oldUrl);
            urls.set(thumbId, URL.createObjectURL(thumb));
            const enviado = await enviarFoto({ ...foto, id: thumbId, titulo: `${foto.titulo} (miniatura)` }, thumb);
            const enviados = lerEnviados();
            if (enviado) enviados.add(thumbId);
            else enviados.delete(thumbId);
            guardarEnviados(enviados);
            return enviado;
        } catch {
            toast('A fotografia foi guardada, mas não foi possível gerar a miniatura.', 'warn');
            return false;
        }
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

    function copiarCanvas(source) {
        const copy = document.createElement('canvas');
        copy.width = source.width;
        copy.height = source.height;
        copy.getContext('2d').drawImage(source, 0, 0);
        return copy;
    }

    function cancelarAjustesPendentes() {
        if (!editorState) return;
        editorState.adjustmentRevision = (editorState.adjustmentRevision || 0) + 1;
        editorState.resolveAdjustment?.();
        editorState.resolveAdjustment = null;
        editorState.pendingAdjustment = null;
    }

    function atualizarBaseEditor() {
        const canvas = document.getElementById('caderno-editor-canvas');
        if (editorState && canvas) {
            cancelarAjustesPendentes();
            editorState.baseCanvas = copiarCanvas(canvas);
        }
    }

    function consolidarEdicao() {
        if (!editorState) return;
        atualizarBaseEditor();
        editorState.mode = 'original';
        ['caderno-editor-brightness', 'caderno-editor-contrast', 'caderno-editor-saturation'].forEach((id) => {
            document.getElementById(id).value = 100;
        });
        document.getElementById('caderno-editor-sharpness').value = 0;
        document.querySelectorAll('[data-caderno-mode]').forEach((button) => {
            button.classList.toggle('is-active', button.dataset.cadernoMode === 'original');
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
            consolidarEdicao();
        };
        img.src = snapshot;
    }

    function editorUndo() {
        if (!editorState || editorState.historyIndex <= 0) return;
        cancelarAjustesPendentes();
        editorState.historyIndex -= 1;
        restaurarSnapshot(editorState.history[editorState.historyIndex]);
    }

    function editorRedo() {
        if (!editorState || editorState.historyIndex >= editorState.history.length - 1) return;
        cancelarAjustesPendentes();
        editorState.historyIndex += 1;
        restaurarSnapshot(editorState.history[editorState.historyIndex]);
    }

    function aplicarAjustes() {
        if (!editorState) return;
        cancelarAjustesPendentes();
        const revision = editorState.adjustmentRevision;
        const canvas = document.getElementById('caderno-editor-canvas');
        if (!canvas || !editorState.baseCanvas) return;
        const ctx = canvas.getContext('2d');
        const base = editorState.baseCanvas;
        canvas.width = base.width;
        canvas.height = base.height;
        const brilho = Number(document.getElementById('caderno-editor-brightness')?.value || 100);
        const contraste = Number(document.getElementById('caderno-editor-contrast')?.value || 100);
        const saturacao = Number(document.getElementById('caderno-editor-saturation')?.value || 100);
        const nitidez = Number(document.getElementById('caderno-editor-sharpness')?.value || 0) / 100 * 0.35;
        const mode = editorState.mode || 'original';
        ctx.filter = `brightness(${brilho}%) contrast(${contraste}%) saturate(${saturacao}%)`;
        ctx.drawImage(base, 0, 0);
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
        if (nitidez > 0) {
            const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const source = image.data;
            const sharpened = new Uint8ClampedArray(source);
            const width = canvas.width;
            const height = canvas.height;
            editorState.pendingAdjustment = new Promise((resolve) => {
                editorState.resolveAdjustment = resolve;
                const processRows = (startY) => {
                    if (!editorState || editorState.adjustmentRevision !== revision) {
                        resolve();
                        return;
                    }
                    const endY = Math.min(height - 1, startY + 48);
                    for (let y = startY; y < endY; y += 1) {
                        for (let x = 1; x < width - 1; x += 1) {
                            const i = (y * width + x) * 4;
                            for (let channel = 0; channel < 3; channel += 1) {
                                const neighbors = source[i - 4 + channel] + source[i + 4 + channel]
                                    + source[i - width * 4 + channel] + source[i + width * 4 + channel];
                                sharpened[i + channel] = source[i + channel] * (1 + 4 * nitidez) - neighbors * nitidez;
                            }
                        }
                    }
                    if (endY < height - 1) {
                        requestAnimationFrame(() => processRows(endY));
                        return;
                    }
                    if (editorState?.adjustmentRevision === revision) {
                        image.data.set(sharpened);
                        ctx.putImageData(image, 0, 0);
                    }
                    editorState.resolveAdjustment = null;
                    resolve();
                };
                requestAnimationFrame(() => processRows(1));
            });
        }
    }

    function atualizarOverlayEditor() {
        const svg = document.getElementById('caderno-editor-overlay');
        const canvas = document.getElementById('caderno-editor-canvas');
        if (!svg || !canvas || !editorState) return;
        const parent = svg.parentElement;
        const rect = canvas.getBoundingClientRect();
        const bounds = parent.getBoundingClientRect();
        const scaleX = rect.width / canvas.width;
        const scaleY = rect.height / canvas.height;
        const point = (p) => ({
            x: rect.left - bounds.left + p.x * scaleX,
            y: rect.top - bounds.top + p.y * scaleY,
        });
        svg.setAttribute('viewBox', `0 0 ${parent.clientWidth} ${parent.clientHeight}`);

        const cropRect = document.getElementById('caderno-editor-crop-rect');
        const cropHandles = document.getElementById('caderno-editor-crop-handles');
        if (editorState.crop) {
            const a = point({ x: editorState.crop.x, y: editorState.crop.y });
            const b = point({ x: editorState.crop.x + editorState.crop.width, y: editorState.crop.y + editorState.crop.height });
            cropRect.hidden = false;
            cropRect.setAttribute('x', String(a.x));
            cropRect.setAttribute('y', String(a.y));
            cropRect.setAttribute('width', String(Math.max(0, b.x - a.x)));
            cropRect.setAttribute('height', String(Math.max(0, b.y - a.y)));
            cropHandles.replaceChildren();
            [
                ['nw', editorState.crop.x, editorState.crop.y],
                ['ne', editorState.crop.x + editorState.crop.width, editorState.crop.y],
                ['se', editorState.crop.x + editorState.crop.width, editorState.crop.y + editorState.crop.height],
                ['sw', editorState.crop.x, editorState.crop.y + editorState.crop.height],
            ].forEach(([name, x, y]) => {
                const p = point({ x, y });
                const handle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
                handle.setAttribute('cx', String(p.x));
                handle.setAttribute('cy', String(p.y));
                handle.setAttribute('r', '7');
                handle.dataset.cropCorner = name;
                cropHandles.append(handle);
            });
        } else {
            cropRect.hidden = true;
            cropHandles.replaceChildren();
        }

        const polygon = document.getElementById('caderno-editor-polygon');
        const corners = document.getElementById('caderno-editor-corners');
        if (editorState.perspectivePoints?.length) {
            const points = editorState.perspectivePoints.map(point);
            polygon.hidden = points.length !== 4;
            if (points.length === 4) polygon.setAttribute('points', points.map((p) => `${p.x},${p.y}`).join(' '));
            corners.replaceChildren();
            points.forEach((p, index) => {
                const handle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
                handle.setAttribute('cx', String(p.x));
                handle.setAttribute('cy', String(p.y));
                handle.setAttribute('r', '8');
                handle.dataset.perspectiveCorner = String(index);
                corners.append(handle);
            });
        } else {
            polygon.hidden = true;
            corners.replaceChildren();
        }
    }

    function pontoNoCanvas(event) {
        const canvas = document.getElementById('caderno-editor-canvas');
        const rect = canvas.getBoundingClientRect();
        return {
            x: Math.max(0, Math.min(canvas.width, (event.clientX - rect.left) * canvas.width / rect.width)),
            y: Math.max(0, Math.min(canvas.height, (event.clientY - rect.top) * canvas.height / rect.height)),
        };
    }

    function definirZoomEditor(zoom) {
        if (!editorState) return;
        editorState.zoom = Math.max(0.5, Math.min(2.5, zoom));
        const canvas = document.getElementById('caderno-editor-canvas');
        if (canvas) {
            if (editorState.zoom === 1) {
                canvas.style.width = '';
                canvas.style.maxWidth = '';
                canvas.style.maxHeight = '';
            } else {
                const fitWidth = editorState.fitWidth || canvas.getBoundingClientRect().width;
                canvas.style.width = `${fitWidth * editorState.zoom}px`;
                canvas.style.maxWidth = 'none';
                canvas.style.maxHeight = 'none';
            }
        }
        document.getElementById('caderno-editor-zoom-label').textContent = `${Math.round(editorState.zoom * 100)}%`;
        requestAnimationFrame(() => {
            if (!editorState) return;
            if (editorState.zoom === 1) {
                editorState.fitWidth = canvas.getBoundingClientRect().width;
            }
            atualizarOverlayEditor();
        });
    }

    function detetarPagina() {
        const canvas = document.getElementById('caderno-editor-canvas');
        if (!canvas || !editorState) return;
        const sample = document.createElement('canvas');
        const scale = Math.min(1, 320 / Math.max(canvas.width, canvas.height));
        sample.width = Math.max(1, Math.round(canvas.width * scale));
        sample.height = Math.max(1, Math.round(canvas.height * scale));
        const ctx = sample.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(canvas, 0, 0, sample.width, sample.height);
        const pixels = ctx.getImageData(0, 0, sample.width, sample.height).data;
        const candidates = [];
        for (let y = 0; y < sample.height; y += 2) {
            for (let x = 0; x < sample.width; x += 2) {
                const i = (y * sample.width + x) * 4;
                const r = pixels[i];
                const g = pixels[i + 1];
                const b = pixels[i + 2];
                const luminance = r * 0.299 + g * 0.587 + b * 0.114;
                if (luminance > 178 && Math.max(r, g, b) - Math.min(r, g, b) < 85) {
                    candidates.push({ x, y, sum: x + y, diff: x - y });
                }
            }
        }
        if (candidates.length < sample.width * sample.height * 0.015) {
            toast('Não foi possível detetar a folha. Ajusta os quatro cantos manualmente.', 'warn');
            editorState.perspectivePoints = [];
            editorState.crop = null;
            editorState.tool = 'perspective';
            document.querySelectorAll('[data-caderno-tool]').forEach((button) => {
                button.classList.toggle('is-active', button.dataset.cadernoTool === 'perspective');
            });
            atualizarOverlayEditor();
            return;
        }
        const quantile = (key, q) => {
            const sorted = candidates.map((p) => p[key]).sort((a, b) => a - b);
            return sorted[Math.round((sorted.length - 1) * q)];
        };
        const closest = (key, value) => candidates.reduce((best, p) => (
            Math.abs(p[key] - value) < Math.abs(best[key] - value) ? p : best
        ), candidates[0]);
        const minSum = quantile('sum', 0.02);
        const maxSum = quantile('sum', 0.98);
        const minDiff = quantile('diff', 0.02);
        const maxDiff = quantile('diff', 0.98);
        const rawPoints = [
            closest('sum', minSum),
            closest('diff', maxDiff),
            closest('sum', maxSum),
            closest('diff', minDiff),
        ];
        const factorX = canvas.width / sample.width;
        const factorY = canvas.height / sample.height;
        const points = rawPoints.map((p) => ({ x: p.x * factorX, y: p.y * factorY }));
        const area = Math.abs(points.reduce((sum, p, index) => {
            const next = points[(index + 1) % points.length];
            return sum + p.x * next.y - next.x * p.y;
        }, 0)) / 2;
        if (area < canvas.width * canvas.height * 0.12 || area > canvas.width * canvas.height * 0.995) {
            toast('Não foram encontrados limites claros da folha. Ajusta os quatro cantos manualmente.', 'warn');
            editorState.perspectivePoints = [];
            editorState.crop = null;
            editorState.tool = 'perspective';
            document.querySelectorAll('[data-caderno-tool]').forEach((button) => {
                button.classList.toggle('is-active', button.dataset.cadernoTool === 'perspective');
            });
            atualizarOverlayEditor();
            return;
        }
        editorState.perspectivePoints = points;
        editorState.crop = null;
        editorState.tool = 'perspective';
        document.querySelectorAll('[data-caderno-tool]').forEach((button) => {
            button.classList.toggle('is-active', button.dataset.cadernoTool === 'perspective');
        });
        atualizarOverlayEditor();
        toast('Limites detetados. Ajusta os cantos se necessário e corrige a perspetiva.', 'success');
    }

    function matrizAfinidade(origem, destino) {
        const [p1, p2, p3] = origem;
        const [q1, q2, q3] = destino;
        const det = p1.x * (p2.y - p3.y) + p2.x * (p3.y - p1.y) + p3.x * (p1.y - p2.y);
        if (Math.abs(det) < 0.001) return null;
        const coef = (v1, v2, v3) => [
            (v1 * (p2.y - p3.y) + v2 * (p3.y - p1.y) + v3 * (p1.y - p2.y)) / det,
            (v1 * (p3.x - p2.x) + v2 * (p1.x - p3.x) + v3 * (p2.x - p1.x)) / det,
            (v1 * (p2.x * p3.y - p3.x * p2.y) + v2 * (p3.x * p1.y - p1.x * p3.y) + v3 * (p1.x * p2.y - p2.x * p1.y)) / det,
        ];
        const [a, c, e] = coef(q1.x, q2.x, q3.x);
        const [b, d, f] = coef(q1.y, q2.y, q3.y);
        return { a, b, c, d, e, f };
    }

    function desenharTriangulo(ctx, origem, pontosOrigem, pontosDestino) {
        const matrix = matrizAfinidade(pontosOrigem, pontosDestino);
        if (!matrix) throw new Error('perspetiva');
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(pontosDestino[0].x, pontosDestino[0].y);
        ctx.lineTo(pontosDestino[1].x, pontosDestino[1].y);
        ctx.lineTo(pontosDestino[2].x, pontosDestino[2].y);
        ctx.closePath();
        ctx.clip();
        ctx.setTransform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f);
        ctx.drawImage(origem, 0, 0);
        ctx.restore();
    }

    function corrigirPerspetiva() {
        const canvas = document.getElementById('caderno-editor-canvas');
        const points = editorState?.perspectivePoints;
        if (!canvas || !points || points.length !== 4) {
            toast('Deteta a folha ou seleciona os quatro cantos antes de corrigir.', 'warn');
            return;
        }
        try {
            cancelarAjustesPendentes();
            const [tl, tr, br, bl] = points;
            const width = Math.max(Math.hypot(tr.x - tl.x, tr.y - tl.y), Math.hypot(br.x - bl.x, br.y - bl.y));
            const height = Math.max(Math.hypot(bl.x - tl.x, bl.y - tl.y), Math.hypot(br.x - tr.x, br.y - tr.y));
            const source = copiarCanvas(canvas);
            const target = document.createElement('canvas');
            target.width = Math.max(1, Math.round(width));
            target.height = Math.max(1, Math.round(height));
            const ctx = target.getContext('2d');
            const dst = [
                { x: 0, y: 0 },
                { x: target.width, y: 0 },
                { x: target.width, y: target.height },
                { x: 0, y: target.height },
            ];
            desenharTriangulo(ctx, source, [tl, tr, br], [dst[0], dst[1], dst[2]]);
            desenharTriangulo(ctx, source, [tl, br, bl], [dst[0], dst[2], dst[3]]);
            canvas.width = target.width;
            canvas.height = target.height;
            canvas.getContext('2d').drawImage(target, 0, 0);
            editorState.perspectivePoints = null;
            editorState.crop = null;
            consolidarEdicao();
            atualizarOverlayEditor();
            snapshotEditorCanvas();
        } catch {
            toast('Não foi possível corrigir a perspetiva desta fotografia.', 'error');
        }
    }

    function aplicarRecorte() {
        const canvas = document.getElementById('caderno-editor-canvas');
        const crop = editorState?.crop;
        if (!canvas || !crop || crop.width < 20 || crop.height < 20) {
            toast('Seleciona uma área maior para recortar.', 'warn');
            return;
        }
        cancelarAjustesPendentes();
        const cropped = document.createElement('canvas');
        cropped.width = Math.round(crop.width);
        cropped.height = Math.round(crop.height);
        cropped.getContext('2d').drawImage(canvas, crop.x, crop.y, crop.width, crop.height, 0, 0, cropped.width, cropped.height);
        canvas.width = cropped.width;
        canvas.height = cropped.height;
        canvas.getContext('2d').drawImage(cropped, 0, 0);
        editorState.crop = null;
        consolidarEdicao();
        atualizarOverlayEditor();
        snapshotEditorCanvas();
    }

    function rodarGraus(source, degrees) {
        const radians = degrees * Math.PI / 180;
        const width = Math.ceil(Math.abs(source.width * Math.cos(radians)) + Math.abs(source.height * Math.sin(radians)));
        const height = Math.ceil(Math.abs(source.width * Math.sin(radians)) + Math.abs(source.height * Math.cos(radians)));
        const rotated = document.createElement('canvas');
        rotated.width = width;
        rotated.height = height;
        const ctx = rotated.getContext('2d');
        ctx.translate(width / 2, height / 2);
        ctx.rotate(radians);
        ctx.drawImage(source, -source.width / 2, -source.height / 2);
        return rotated;
    }

    function rodarCanvasCanvas(direita) {
        if (!editorState) return;
        cancelarAjustesPendentes();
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
        consolidarEdicao();
        editorState.crop = null;
        editorState.perspectivePoints = null;
        atualizarOverlayEditor();
        snapshotEditorCanvas();
    }

    async function abrirEditorBlob(blob, options = {}) {
        const dlg = document.getElementById('caderno-editor');
        const canvas = document.getElementById('caderno-editor-canvas');
        if (!dlg || !canvas) return false;
        try {
            const img = await carregarImagemBlob(blob);
            const maxSide = 2400;
            const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
            canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
            canvas.style.width = '';
            canvas.style.maxWidth = '';
            canvas.style.maxHeight = '';
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

            const originalBlob = options.originalBlob || blob;
            const originalImage = options.originalBlob ? await carregarImagemBlob(options.originalBlob) : img;
            const original = document.createElement('canvas');
            const originalScale = Math.min(1, maxSide / Math.max(originalImage.naturalWidth, originalImage.naturalHeight));
            original.width = Math.max(1, Math.round(originalImage.naturalWidth * originalScale));
            original.height = Math.max(1, Math.round(originalImage.naturalHeight * originalScale));
            original.getContext('2d').drawImage(originalImage, 0, 0, original.width, original.height);

            editorState = {
                existing: options.foto || null,
                originalBlob,
                originalCanvas: original,
                baseCanvas: copiarCanvas(canvas),
                originalNeedsSave: !options.foto || !!options.originalMissing || !options.foto.originalId,
                mode: 'original',
                zoom: 1,
                history: [canvas.toDataURL('image/jpeg', 0.92)],
                historyIndex: 0,
                drawing: false,
                tool: 'crop',
                crop: null,
                perspectivePoints: null,
            };

            document.getElementById('caderno-editor-title').value = options.foto?.titulo || '';
            document.getElementById('caderno-editor-disciplina').value = options.foto?.disciplina || options.disciplina || 'Geral';
            document.getElementById('caderno-editor-date').value = options.foto?.dia || options.dia || hojeISO();
            document.getElementById('caderno-editor-topic').value = options.foto?.topico || '';
            document.getElementById('caderno-editor-observations').value = options.foto?.observacoes || '';
            document.getElementById('caderno-editor-brightness').value = 100;
            document.getElementById('caderno-editor-contrast').value = 100;
            document.getElementById('caderno-editor-saturation').value = 100;
            document.getElementById('caderno-editor-sharpness').value = 0;
            document.getElementById('caderno-editor-straighten').value = 0;
            document.getElementById('caderno-editor-zoom-label').textContent = '100%';
            document.querySelectorAll('[data-caderno-mode]').forEach((button) => {
                button.classList.toggle('is-active', button.dataset.cadernoMode === 'original');
            });
            document.querySelectorAll('[data-caderno-tool]').forEach((button) => {
                button.classList.toggle('is-active', button.dataset.cadernoTool === 'crop');
            });
            dlg.showModal();
            requestAnimationFrame(() => {
                if (!editorState) return;
                editorState.fitWidth = canvas.getBoundingClientRect().width;
                atualizarOverlayEditor();
            });
            return true;
        } catch {
            toast('Não foi possível abrir o editor.', 'error');
            return false;
        }
    }

    async function abrirProximoImport() {
        if (editorState || editorOpening || !filaImportacao.length) return;
        editorOpening = true;
        const proximo = filaImportacao.shift();
        let abriu = false;
        try {
            abriu = await abrirEditorBlob(proximo.blob, proximo.options);
        } finally {
            editorOpening = false;
        }
        if (!abriu) abrirProximoImport();
    }

    async function abrirFotoParaEditar(foto) {
        let blob = await lerFoto(foto.id).catch(() => null);
        if (!blob) blob = await buscarRemota(foto);
        if (!blob) {
            toast('Não foi possível carregar esta fotografia.', 'error');
            return;
        }
        let originalBlob = null;
        if (foto.originalId) {
            originalBlob = await lerFoto(foto.originalId).catch(() => null);
            if (!originalBlob) originalBlob = await buscarRemota({ ...foto, id: foto.originalId });
            if (!originalBlob) toast('Original indisponível; ao guardar, a versão atual será preservada como referência.', 'warn');
        }
        await abrirEditorBlob(blob, {
            foto,
            originalBlob: originalBlob || blob,
            originalMissing: !!foto.originalId && !originalBlob,
        });
    }

    function enfileirarImportacoes(files) {
        const disciplinaSelecionada = document.getElementById('caderno-disciplina')?.value || 'Geral';
        const options = {
            dia: document.getElementById('caderno-dia')?.value || hojeISO(),
            disciplina: disciplinaSelecionada === 'todas' ? 'Geral' : disciplinaSelecionada,
        };
        const validos = [...files].filter((file) => (
            ['image/jpeg', 'image/png', 'image/webp'].includes(file.type)
            || /\.(jpe?g|png|webp)$/i.test(file.name || '')
        ));
        if (!validos.length) {
            toast('Escolhe imagens JPEG, PNG ou WebP.', 'warn');
            return;
        }
        if (validos.length !== files.length) toast('Alguns ficheiros foram ignorados. Usa JPEG, PNG ou WebP.', 'warn');
        filaImportacao.push(...validos.map((blob) => ({ blob, options })));
        abrirProximoImport();
    }

    async function guardarEditor() {
        if (!editorState) return;
        const state = editorState;
        const canvas = document.getElementById('caderno-editor-canvas');
        const saveButton = document.getElementById('caderno-editor-save');
        if (!canvas || !saveButton) return;
        saveButton.disabled = true;
        try {
            await state.pendingAdjustment;
            if (editorState !== state) return;
            const blob = await canvasParaBlob(canvas, 0.92);
            if (!blob || !blob.size) throw new Error('blob');
            const titulo = document.getElementById('caderno-editor-title')?.value.trim();
            const disciplina = document.getElementById('caderno-editor-disciplina')?.value || 'Geral';
            const dia = document.getElementById('caderno-editor-date')?.value || hojeISO();
            const topico = document.getElementById('caderno-editor-topic')?.value.trim() || '';
            const observacoes = document.getElementById('caderno-editor-observations')?.value.trim() || '';

            if (editorState.existing) {
                const foto = editorState.existing;
                let originalEnviado = true;
                if (!foto.originalId || editorState.originalNeedsSave) {
                    foto.originalId = foto.originalId || `${foto.id}_original`;
                    await guardarFoto(foto.originalId, editorState.originalBlob);
                    originalEnviado = await enviarFoto({ ...foto, id: foto.originalId, titulo: `${foto.titulo} (original)` }, editorState.originalBlob);
                    if (originalEnviado) {
                        const enviados = lerEnviados();
                        enviados.add(foto.originalId);
                        guardarEnviados(enviados);
                    } else {
                        const enviados = lerEnviados();
                        enviados.delete(foto.originalId);
                        guardarEnviados(enviados);
                    }
                    editorState.originalNeedsSave = false;
                }
                await guardarFoto(foto.id, blob);
                foto.titulo = titulo || foto.titulo;
                foto.disciplina = disciplina;
                foto.dia = dia;
                foto.data = dia;
                foto.observacoes = observacoes;
                foto.topico = topico;
                foto.tamanho = blob.size;
                const oldUrl = urls.get(foto.id);
                if (oldUrl && oldUrl.startsWith('blob:')) URL.revokeObjectURL(oldUrl);
                urls.delete(foto.id);
                const enviados = lerEnviados();
                enviados.delete(foto.id);
                guardarEnviados(enviados);
                const enviado = await enviarFoto(foto, blob);
                if (enviado) {
                    const atuais = lerEnviados();
                    atuais.add(foto.id);
                    guardarEnviados(atuais);
                }
                await atualizarMiniatura(foto, blob);
                guardar();
                toast('Fotografia atualizada.', 'success');
                if (!enviado || !originalEnviado) {
                    toast('A fotografia foi atualizada localmente; a sincronização será repetida quando possível.', 'warn');
                }
            } else {
                const id = novoId();
                const originalId = `${id}_original`;
                await guardarFoto(originalId, editorState.originalBlob);
                try {
                    await guardarFoto(id, blob);
                } catch (error) {
                    await apagarFoto(originalId).catch(() => {});
                    throw error;
                }
                const jaNoDia = fotos.filter((f) => f.dia === dia).length;
                const entrada = {
                    id,
                    titulo: titulo || `Foto ${dia} (${jaNoDia + 1})`,
                    dia,
                    disciplina,
                    data: dia,
                    tamanho: blob.size,
                    observacoes,
                    topico,
                    originalId,
                    transcricao: '',
                    transcritoEm: 0,
                    transcritoPor: '',
                };
                const miniaturaEnviada = await atualizarMiniatura(entrada, blob);
                const [fotoEnviada, originalEnviado] = await Promise.all([
                    enviarFoto(entrada, blob),
                    enviarFoto({ ...entrada, id: originalId, titulo: `${entrada.titulo} (original)` }, editorState.originalBlob),
                ]);
                const enviados = lerEnviados();
                if (fotoEnviada) enviados.add(id);
                if (originalEnviado) enviados.add(originalId);
                if (miniaturaEnviada) enviados.add(`${id}_thumb`);
                guardarEnviados(enviados);
                fotos.push(entrada);
                guardar();
                toast('Fotografia guardada no caderno.', 'success');
                if (!fotoEnviada || !originalEnviado || !miniaturaEnviada) {
                    toast('A fotografia ficou guardada neste aparelho; a sincronização será repetida quando possível.', 'warn');
                }
            }
            document.getElementById('caderno-editor')?.close();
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
        if (foto.topico) {
            const topic = document.createElement('span');
            topic.textContent = `· ${foto.topico}`;
            topic.title = foto.topico;
            meta.append(topic);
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
            const url = await urlMiniatura(foto);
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
            if (filtroPesquisa && !normalizar(`${f.titulo} ${f.disciplina} ${f.topico || ''} ${f.observacoes || ''}`).includes(normalizar(filtroPesquisa))) return false;
            if (filtroData && f.dia !== filtroData) return false;
            return true;
        });
        fotosVisiveis = filtradas;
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
        fotoVisualizada = id;
        const img = document.getElementById('caderno-viewer-img');
        img.src = url;
        img.alt = foto.titulo;
        const dl = document.getElementById('caderno-viewer-download');
        dl.href = url;
        dl.download = `${foto.titulo}.jpg`;
        atualizarNavegacaoVisualizador();
        if (!dialogo().open) dialogo().showModal();
    }

    function atualizarNavegacaoVisualizador() {
        const lista = fotosVisiveis.length ? fotosVisiveis : fotos;
        const index = lista.findIndex((foto) => foto.id === fotoVisualizada);
        const position = document.getElementById('caderno-viewer-position');
        const prev = document.getElementById('caderno-viewer-prev');
        const next = document.getElementById('caderno-viewer-next');
        if (position) position.textContent = index >= 0 ? `${index + 1} / ${lista.length}` : '';
        if (prev) prev.disabled = index <= 0;
        if (next) next.disabled = index < 0 || index >= lista.length - 1;
    }

    function navegarVisualizador(delta) {
        const lista = fotosVisiveis.length ? fotosVisiveis : fotos;
        const index = lista.findIndex((foto) => foto.id === fotoVisualizada);
        const next = lista[index + delta];
        if (next) abrir(next.id);
    }

    function fechar() {
        const dlg = dialogo();
        if (!dlg) return;
        if (dlg.open) dlg.close();
        const img = document.getElementById('caderno-viewer-img');
        if (img) img.removeAttribute('src');
        fotoVisualizada = '';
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

            await atualizarMiniatura(foto, rodado);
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
        const idsApagar = [id, `${id}_thumb`, foto.originalId].filter(Boolean);
        for (const idApagar of idsApagar) {
            const url = urls.get(idApagar);
            if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
            urls.delete(idApagar);
            try { await apagarFoto(idApagar); } catch { /* segue */ }
            await apagarRemota(idApagar);
        }
        registarApagados(idsApagar);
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
                enfileirarImportacoes([...input.files]);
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
                    await abrirFotoParaEditar(foto);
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
                enfileirarImportacoes([...(evento.dataTransfer?.files || [])]);
            });
        }

        const visor = dialogo();
        if (visor && !visor.dataset.cadernoBound) {
            visor.dataset.cadernoBound = 'true';
            document.getElementById('caderno-viewer-prev')?.addEventListener('click', () => navegarVisualizador(-1));
            document.getElementById('caderno-viewer-next')?.addEventListener('click', () => navegarVisualizador(1));
            visor.addEventListener('click', (evento) => {
                if (evento.target.closest('#caderno-viewer-close') || evento.target === visor) fechar();
            });
        }

        const editorDlg = document.getElementById('caderno-editor');
        if (editorDlg && !editorDlg.dataset.cadernoBound) {
            editorDlg.dataset.cadernoBound = '1';
            const fecharEditor = () => { if (editorDlg.open) editorDlg.close(); };
            document.getElementById('caderno-editor-close')?.addEventListener('click', fecharEditor);
            document.getElementById('caderno-editor-cancel')?.addEventListener('click', fecharEditor);
            editorDlg.addEventListener('close', () => {
                editorState = null;
                abrirProximoImport();
            });
            document.getElementById('caderno-editor-save')?.addEventListener('click', guardarEditor);
            document.getElementById('caderno-editor-detect')?.addEventListener('click', detetarPagina);
            document.getElementById('caderno-editor-apply-crop')?.addEventListener('click', aplicarRecorte);
            document.getElementById('caderno-editor-apply-perspective')?.addEventListener('click', corrigirPerspetiva);
            document.getElementById('caderno-editor-left')?.addEventListener('click', () => rodarCanvasCanvas(false));
            document.getElementById('caderno-editor-right')?.addEventListener('click', () => rodarCanvasCanvas(true));
            document.getElementById('caderno-editor-undo')?.addEventListener('click', editorUndo);
            document.getElementById('caderno-editor-redo')?.addEventListener('click', editorRedo);
            document.getElementById('caderno-editor-zoom-in')?.addEventListener('click', () => {
                if (!editorState) return;
                definirZoomEditor((editorState.zoom || 1) + 0.25);
            });
            document.getElementById('caderno-editor-zoom-out')?.addEventListener('click', () => {
                if (!editorState) return;
                definirZoomEditor((editorState.zoom || 1) - 0.25);
            });
            document.getElementById('caderno-editor-reset')?.addEventListener('click', () => {
                if (!editorState) return;
                cancelarAjustesPendentes();
                const canvas = document.getElementById('caderno-editor-canvas');
                canvas.width = editorState.originalCanvas.width;
                canvas.height = editorState.originalCanvas.height;
                canvas.getContext('2d').drawImage(editorState.originalCanvas, 0, 0);
                definirZoomEditor(1);
                editorState.baseCanvas = copiarCanvas(canvas);
                editorState.mode = 'original';
                editorState.crop = null;
                editorState.perspectivePoints = null;
                ['caderno-editor-brightness', 'caderno-editor-contrast', 'caderno-editor-saturation'].forEach((id) => {
                    document.getElementById(id).value = 100;
                });
                document.getElementById('caderno-editor-sharpness').value = 0;
                document.getElementById('caderno-editor-straighten').value = 0;
                document.querySelectorAll('[data-caderno-mode]').forEach((button) => {
                    button.classList.toggle('is-active', button.dataset.cadernoMode === 'original');
                });
                atualizarOverlayEditor();
                snapshotEditorCanvas();
            });
            ['caderno-editor-brightness', 'caderno-editor-contrast', 'caderno-editor-saturation'].forEach((id) => {
                const input = document.getElementById(id);
                input?.addEventListener('input', aplicarAjustes);
                input?.addEventListener('change', async () => {
                    await editorState?.pendingAdjustment;
                    snapshotEditorCanvas();
                });
            });
            const sharpness = document.getElementById('caderno-editor-sharpness');
            sharpness?.addEventListener('input', aplicarAjustes);
            sharpness?.addEventListener('change', async () => {
                await editorState?.pendingAdjustment;
                snapshotEditorCanvas();
            });
            const straighten = document.getElementById('caderno-editor-straighten');
            straighten?.addEventListener('input', () => {
                if (!editorState) return;
                if (!editorState.straightenSource) {
                    cancelarAjustesPendentes();
                    editorState.straightenSource = copiarCanvas(document.getElementById('caderno-editor-canvas'));
                }
                const rotated = rodarGraus(editorState.straightenSource, Number(straighten.value));
                const canvas = document.getElementById('caderno-editor-canvas');
                canvas.width = rotated.width;
                canvas.height = rotated.height;
                canvas.getContext('2d').drawImage(rotated, 0, 0);
                requestAnimationFrame(atualizarOverlayEditor);
            });
            straighten?.addEventListener('change', () => {
                if (!editorState) return;
                consolidarEdicao();
                editorState.straightenSource = null;
                snapshotEditorCanvas();
                straighten.value = 0;
            });
            document.querySelectorAll('[data-caderno-mode]').forEach((button) => button.addEventListener('click', async () => {
                if (!editorState) return;
                editorState.mode = button.dataset.cadernoMode;
                document.querySelectorAll('[data-caderno-mode]').forEach((b) => b.classList.toggle('is-active', b === button));
                aplicarAjustes();
                await editorState?.pendingAdjustment;
                snapshotEditorCanvas();
            }));
            document.querySelectorAll('[data-caderno-tool]').forEach((button) => button.addEventListener('click', () => {
                if (!editorState) return;
                editorState.tool = button.dataset.cadernoTool;
                if (editorState.tool === 'crop') editorState.perspectivePoints = null;
                if (editorState.tool === 'perspective') editorState.crop = null;
                document.querySelectorAll('[data-caderno-tool]').forEach((b) => b.classList.toggle('is-active', b === button));
                atualizarOverlayEditor();
            }));
            const canvas = document.getElementById('caderno-editor-canvas');
            const overlay = document.getElementById('caderno-editor-overlay');
            let drawing = false;
            let cropStart = null;
            window.addEventListener('resize', () => requestAnimationFrame(() => {
                if (!editorState) return;
                if (editorState.zoom === 1) editorState.fitWidth = canvas.getBoundingClientRect().width;
                atualizarOverlayEditor();
            }), { passive: true });
            canvas?.addEventListener('pointerdown', (event) => {
                if (!editorState) return;
                cancelarAjustesPendentes();
                const { x, y } = pontoNoCanvas(event);
                if (['draw', 'highlight'].includes(editorState.tool)) {
                    drawing = true;
                    canvas.setPointerCapture?.(event.pointerId);
                    editorState.lastStrokePoint = { x, y };
                } else if (editorState.tool === 'crop') {
                    cropStart = { x, y };
                    editorState.crop = { x, y, width: 0, height: 0 };
                    canvas.setPointerCapture?.(event.pointerId);
                } else if (editorState.tool === 'perspective') {
                    if (!editorState.perspectivePoints || editorState.perspectivePoints.length === 4) {
                        editorState.perspectivePoints = [];
                    }
                    editorState.perspectivePoints.push({ x, y });
                    atualizarOverlayEditor();
                    if (editorState.perspectivePoints.length === 4) {
                        toast('Quatro cantos selecionados. Corrige a perspetiva.', 'info');
                    }
                } else if (editorState.tool === 'text') {
                    const note = window.prompt('Texto da nota');
                    if (note) {
                        const ctx = canvas.getContext('2d');
                        ctx.fillStyle = '#8585f5';
                        ctx.font = `${Math.max(18, Math.round(canvas.width / 38))}px Inter, sans-serif`;
                        ctx.fillText(note.slice(0, 80), x, y);
                        consolidarEdicao();
                        snapshotEditorCanvas();
                    }
                }
            });
            canvas?.addEventListener('pointermove', (event) => {
                if (!editorState) return;
                const { x, y } = pontoNoCanvas(event);
                if (cropStart && editorState.tool === 'crop') {
                    editorState.crop = {
                        x: Math.min(cropStart.x, x),
                        y: Math.min(cropStart.y, y),
                        width: Math.abs(x - cropStart.x),
                        height: Math.abs(y - cropStart.y),
                    };
                    atualizarOverlayEditor();
                    return;
                }
                if (!drawing) return;
                const ctx = canvas.getContext('2d');
                const last = editorState.lastStrokePoint || { x, y };
                ctx.beginPath();
                ctx.moveTo(last.x, last.y);
                ctx.lineTo(x, y);
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                ctx.lineWidth = editorState.tool === 'highlight'
                    ? Math.max(16, canvas.width / 45)
                    : Math.max(3, canvas.width / 500);
                ctx.strokeStyle = editorState.tool === 'highlight' ? 'rgba(255, 220, 90, 0.34)' : '#8585f5';
                ctx.stroke();
                editorState.lastStrokePoint = { x, y };
            });
            canvas?.addEventListener('pointerup', (event) => {
                if (drawing) {
                    consolidarEdicao();
                    snapshotEditorCanvas();
                }
                drawing = false;
                cropStart = null;
                if (editorState?.crop && (editorState.crop.width < 20 || editorState.crop.height < 20)) editorState.crop = null;
                if (editorState) editorState.lastStrokePoint = null;
                atualizarOverlayEditor();
            });
            canvas?.addEventListener('pointercancel', () => {
                drawing = false;
                cropStart = null;
                if (editorState) editorState.lastStrokePoint = null;
            });
            overlay?.addEventListener('pointerdown', (event) => {
                if (!editorState) return;
                const target = event.target.closest('[data-perspective-corner], [data-crop-corner]');
                if (!target) return;
                event.preventDefault();
                const perspectiveIndex = target.dataset.perspectiveCorner;
                const cropCorner = target.dataset.cropCorner;
                editorState.draggingOverlay = perspectiveIndex !== undefined
                    ? { kind: 'perspective', index: Number(perspectiveIndex) }
                    : { kind: 'crop', corner: cropCorner };
                overlay.setPointerCapture?.(event.pointerId);
            });
            overlay?.addEventListener('pointermove', (event) => {
                const drag = editorState?.draggingOverlay;
                if (!drag) return;
                const p = pontoNoCanvas(event);
                if (drag.kind === 'perspective') {
                    editorState.perspectivePoints[drag.index] = p;
                } else if (editorState.crop) {
                    const crop = editorState.crop;
                    let left = crop.x;
                    let top = crop.y;
                    let right = crop.x + crop.width;
                    let bottom = crop.y + crop.height;
                    if (drag.corner.includes('w')) left = p.x;
                    if (drag.corner.includes('e')) right = p.x;
                    if (drag.corner.includes('n')) top = p.y;
                    if (drag.corner.includes('s')) bottom = p.y;
                    editorState.crop = {
                        x: Math.max(0, Math.min(left, right)),
                        y: Math.max(0, Math.min(top, bottom)),
                        width: Math.abs(right - left),
                        height: Math.abs(bottom - top),
                    };
                }
                atualizarOverlayEditor();
            });
            ['pointerup', 'pointercancel'].forEach((eventName) => overlay?.addEventListener(eventName, () => {
                if (editorState) editorState.draggingOverlay = null;
            }));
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
            const ids = [foto.id, foto.originalId, `${foto.id}_thumb`].filter(Boolean);
            for (const id of ids) {
                if (presentes ? presentes.has(id) : enviados.has(id)) {
                    if (!enviados.has(id)) {
                        enviados.add(id);
                        mudou = true;
                    }
                    continue;
                }
                let blob = null;
                try {
                    blob = await lerFoto(id);
                } catch { blob = null; }
                if (!blob && id === `${foto.id}_thumb`) {
                    let source = await lerFoto(foto.id).catch(() => null);
                    if (!source) source = await buscarRemota(foto);
                    if (source) {
                        blob = await criarMiniatura(source).catch(() => null);
                        if (blob) await guardarFoto(id, blob).catch(() => {});
                    }
                }
                if (!blob || blob.size > FICHEIROS_MAX_BYTES) continue;
                if (await enviarFoto({ ...foto, id }, blob)) {
                    enviados.add(id);
                    mudou = true;
                }
            }
        }
        if (mudou) guardarEnviados(enviados);
    }

    return { carregar, ligar, listar: () => fotos, abrir, apagar, editar: async (id) => {
        const foto = porId(id);
        if (!foto) return;
        await abrirFotoParaEditar(foto);
    } };
})();
