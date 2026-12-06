const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const katex = require('../vendor/katex/katex.min.js');

const window = { katex };
vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, '../src/notas.js'), 'utf8'),
    { window, document: { getElementById: () => null } },
);

test('notas renderizam fórmulas LaTeX inline e em bloco', () => {
    const html = window.NotasPro.renderMarkdownLite(
        'inline $\\alpha + \\beta$\\n\\n$$\\frac{1}{2}$$',
    );

    assert.match(html, /class="katex"/);
    assert.match(html, /class="katex-display"/);
    assert.match(html, /mfrac/);
});

test('notas preservam texto normal escapado junto das fórmulas', () => {
    const html = window.NotasPro.renderMarkdownLite(
        'Texto <img src=x onerror=alert(1)> e \\(x^2\\)',
    );

    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(html, /<img src=x/);
    assert.match(html, /class="katex"/);
});

test('notas reconhecem comandos LaTeX comuns colados sem delimitadores', () => {
    const html = window.NotasPro.renderMarkdownLite(
        'Pela esquerda: \\lim_{x \\to a^+} f(x) • Pela direita: \\lim_{x \\to a^-} f(x)',
    );

    assert.equal((html.match(/class="katex"/g) || []).length, 2);
});
