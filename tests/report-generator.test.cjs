const assert = require('node:assert/strict');
const { test } = require('node:test');
const ReportGenerator = require('../accessibility-inspector/utils/report-generator.js');

test('Markdown is real Markdown and preserves fenced markup without HTML injection', () => {
  const generator = new ReportGenerator();
  const element = '<button>```</button>\n```\n<script>window.injected=true</script>';
  const data = { url: 'https://example.test/', issues: [{ type: 'error', message: '<img src=x onerror=alert(1)>', element,
    details: { criterion: '1.1.1' } }], summary: { total: 1, errors: 1, warnings: 0 } };
  const markdown = generator.generate(data, 'markdown');
  assert.ok(markdown.startsWith('# Отчёт о доступности'));
  assert.ok(markdown.includes('````html\n' + element + '\n````'));
  assert.ok(!markdown.includes('**Сообщение:** <img'));
  assert.ok(markdown.includes('1\\.1\\.1'));
});

test('HTML escapes all contrast and summary fields and rejects executable guide links', () => {
  const generator = new ReportGenerator();
  const payload = '<img src=x onerror=alert(1)>';
  const html = generator.generate({ summary: { total: payload, errors: 1, warnings: 0 }, issues: [{
    type: 'error" onclick="alert(1)', message: payload, details: { ratio: payload, fontSize: payload, textColor: payload,
      suggestions: { current: payload, suggested: payload, currentRatio: 1, suggestedRatio: 7 } },
    guideLinks: [{ title: 'Bad', url: 'javascript:alert(1)' }, { title: 'Good', url: 'https://example.test/' }]
  }] }, 'html');
  assert.ok(!html.includes(payload));
  assert.ok(!html.includes('javascript:'));
  assert.ok(!html.includes('onclick='));
  assert.ok(html.includes('https://example.test/'));
});

test('serialization errors propagate to the caller', () => {
  const data = { issues: [] };
  data.circular = data;
  assert.throws(() => new ReportGenerator().generate(data, 'json'), /Ошибка формирования отчёта/);
});
