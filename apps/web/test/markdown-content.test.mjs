import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MarkdownContent } from '../src/MarkdownContent.ts';
const render = text => renderToStaticMarkup(createElement(MarkdownContent,{text}));

test('deliverables render headings, lists, tables and code as readable content',()=>{
  const html=render('# Result\n\n- first\n- second\n\n| Item | State |\n| --- | --- |\n| one | done |\n\n```html\n<script>alert(1)</script>\n```');
  assert.match(html,/<h1>Result<\/h1>/);
  assert.match(html,/<li>first<\/li>/);
  assert.match(html,/<table>/);
  assert.match(html,/&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html,/<script>/);
});
test('agent HTML and dangerous links do not become executable page content',()=>{
  const html=render('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[bad](javascript:alert%281%29)\n\n[good](https://example.com/report)');
  assert.doesNotMatch(html,/<script|<img|onerror|href="javascript:/);
  assert.match(html,/href="https:\/\/example.com\/report"/);
  assert.match(html,/rel="noreferrer noopener"/);
});
test('images remain explicit links instead of loading remote resources',()=>{
  const html=render('![Diagram](https://example.com/diagram.png)');
  assert.doesNotMatch(html,/<img|rel="preload"/);
  assert.match(html,/href="https:\/\/example.com\/diagram.png"/);
  assert.match(html,/>Diagram<\/a>/);
});
