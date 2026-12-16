/*yJournal — service worker (app shell offline).
   Estratégia: navegação = rede-primeiro (nunca guarda interstitials);
   JS/CSS = rede-primeiro (para apanhar deploys novos assim que há rede);
   fontes/imagens/vendor = cache-primeiro; /api/* nunca passa pela cache.
   Ao mudar ficheiros, subir CACHE para forçar atualização. */
const CACHE = 'study-journal-v66';

const NUCLEO = [
    '/',
    '/index.html',
    '/app.css',
    '/layout.css',
    '/design.css',
    '/dashboard.css',
    '/manifest.webmanifest',
    '/src/dashboard.js',
    '/src/revisao.js',
    '/src/app.js',
    '/src/vault.js',
    '/src/pdfs.js',
    '/src/weekly.js',
    '/src/github-sync.js',
    '/src/conta-sync.js',
    '/src/workspace-sync.js',
    '/src/exames.js',
    '/src/exam-engine.js',
    '/src/weekly-review.js',
    '/data/static/exams.json',
    '/src/notas.js',
    '/src/imagens.js',
    '/src/caderno.js',
    '/src/study-workspace.js',
    '/src/whiteboard.js',
    '/vendor/katex/katex.min.js',
    '/vendor/katex/katex.min.css',
    '/vendor/katex/fonts/KaTeX_AMS-Regular.woff2',
    '/vendor/katex/fonts/KaTeX_Caligraphic-Bold.woff2',
    '/vendor/katex/fonts/KaTeX_Caligraphic-Regular.woff2',
    '/vendor/katex/fonts/KaTeX_Fraktur-Bold.woff2',
    '/vendor/katex/fonts/KaTeX_Fraktur-Regular.woff2',
    '/vendor/katex/fonts/KaTeX_Main-Bold.woff2',
    '/vendor/katex/fonts/KaTeX_Main-BoldItalic.woff2',
    '/vendor/katex/fonts/KaTeX_Main-Italic.woff2',
    '/vendor/katex/fonts/KaTeX_Main-Regular.woff2',
    '/vendor/katex/fonts/KaTeX_Math-BoldItalic.woff2',
    '/vendor/katex/fonts/KaTeX_Math-Italic.woff2',
    '/vendor/katex/fonts/KaTeX_SansSerif-Bold.woff2',
    '/vendor/katex/fonts/KaTeX_SansSerif-Italic.woff2',
    '/vendor/katex/fonts/KaTeX_SansSerif-Regular.woff2',
    '/vendor/katex/fonts/KaTeX_Script-Regular.woff2',
    '/vendor/katex/fonts/KaTeX_Size1-Regular.woff2',
    '/vendor/katex/fonts/KaTeX_Size2-Regular.woff2',
    '/vendor/katex/fonts/KaTeX_Size3-Regular.woff2',
    '/vendor/katex/fonts/KaTeX_Size4-Regular.woff2',
    '/vendor/katex/fonts/KaTeX_Typewriter-Regular.woff2',
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE).then((cache) => cache.addAll(NUCLEO)).then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((chaves) => Promise.all(chaves.filter((c) => c !== CACHE).map((c) => caches.delete(c))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin) return;
    if (event.request.method !== 'GET' || url.pathname.startsWith('/api/')) return;

    if (event.request.mode === 'navigate') {
        event.respondWith(
            fetch(event.request)
                .then(async (resp) => {
                    if (resp && resp.ok) {
                        // Com o túnel em baixo o ngrok devolve 200 com página
                        // de erro: nunca guardar isso como shell da app.
                        const ct = resp.headers.get('content-type') || '';
                        let valida = !ct.includes('text/html');
                        if (!valida) {
                            try {
                                const texto = await resp.clone().text();
                                valida = /StudyJournal/.test(texto) && !/err_ngrok|ngrok-skip|ERR_NGROK/i.test(texto);
                            } catch {
                                valida = false;
                            }
                        }
                        if (valida) {
                            const copia = resp.clone();
                            caches.open(CACHE).then((cache) => cache.put(event.request, copia));
                        } else {
                            const cached = await caches.match(event.request);
                            if (cached) return cached;
                        }
                    }
                    return resp;
                })
                .catch(() => caches.match(event.request).then((r) => r || caches.match('/index.html')).then((r) => r || new Response('', { status: 504 })))
        );
        return;
    }

    // Fontes, imagens e bibliotecas vendor mudam pouco: cache-primeiro.
    const cachePrimeiro = event.request.destination === 'font'
        || event.request.destination === 'image'
        || url.pathname.startsWith('/vendor/');

    if (cachePrimeiro) {
        event.respondWith(
            caches.match(event.request, { ignoreSearch: true }).then((hit) => {
                const rede = fetch(event.request).then((resp) => {
                    if (resp && resp.ok) {
                        const copia = resp.clone();
                        caches.open(CACHE).then((cache) => cache.put(event.request, copia));
                    }
                    return resp;
                }).catch(() => hit);
                return (hit || rede) || new Response('', { status: 504 });
            })
        );
        return;
    }

    // JS, CSS e restantes estáticos: rede-primeiro. Assim um deploy novo
    // aparece logo na visita seguinte, mesmo com a app já instalada (PWA).
    event.respondWith(
        fetch(event.request).then((resp) => {
            if (resp && resp.ok) {
                const copia = resp.clone();
                caches.open(CACHE).then((cache) => cache.put(event.request, copia));
            }
            return resp;
        }).catch(() => caches.match(event.request, { ignoreSearch: true }))
        .then((r) => r || new Response('', { status: 504 }))
    );
});
