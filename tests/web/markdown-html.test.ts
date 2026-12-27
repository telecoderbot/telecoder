import { describe, expect, it } from 'vitest';
import { entitiesToHtml, markdownToHtml, plainToHtml } from '../../src/web/markdown-html.js';

describe('markdownToHtml', () => {
  it('shows HTML as text, wherever it is', () => {
    for (const text of ['<img src=x onerror=alert(1)>', 'a <script>alert(1)</script>', '`<b>`', '```\n<b>\n```', '| <b> |\n| - |\n| <i> |']) {
      expect(markdownToHtml(text)).not.toMatch(/<(img|script|b|i)\b/);
    }
    expect(plainToHtml('<b>"x"</b>')).toBe('<p class="plain">&lt;b&gt;&quot;x&quot;&lt;/b&gt;</p>');
  });

  it('links only to web and mail addresses', () => {
    expect(markdownToHtml('[x](https://a.b/?q="1")')).toContain('href="https://a.b/?q=%221%22"'.replace(/%22/g, '&quot;'));
    for (const url of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'src/a.ts', '//evil.example']) {
      expect(markdownToHtml(`[x](${url})`)).not.toContain('href');
    }
    expect(markdownToHtml('![pic](https://a.b/c.png)')).not.toContain('<img');
  });

  it('draws lists, tables and code', () => {
    expect(markdownToHtml('- a\n- [x] b')).toBe('<ul><li>a</li><li><span class="box">☑</span> b</li></ul>');
    expect(markdownToHtml('3. a')).toBe('<ol start="3"><li>a</li></ol>');
    expect(markdownToHtml('| a | b |\n| - | -: |\n| 1 | 2 |')).toBe(
      '<div class="table"><table><tr><th>a</th><th class="right">b</th></tr><tr><td>1</td><td class="right">2</td></tr></table></div>');
    expect(markdownToHtml('```ts\nx < 1\n```')).toBe('<pre><code>x &lt; 1</code></pre>');
    expect(markdownToHtml('# Title')).toBe('<h3>Title</h3>');
  });
});

describe('entitiesToHtml', () => {
  it('draws what Telegram has formatted, one inside another, and the rest as text', () => {
    expect(entitiesToHtml('Run rm <x> now?', [
      { type: 'code', offset: 4, length: 6 }, { type: 'bold', offset: 0, length: 10 }, { type: 'italic', offset: 11, length: 3 },
    ])).toBe('<div class="plain"><strong>Run <code>rm &lt;x&gt;</code></strong> <em>now</em>?</div>');
    expect(entitiesToHtml('a <b>')).toBe('<div class="plain">a &lt;b&gt;</div>');
  });

  it('links only to where a link may go', () => {
    expect(entitiesToHtml('here', [{ type: 'text_link', offset: 0, length: 4, url: 'https://a.example/' }])).toContain('<a href="https://a.example/"');
    expect(entitiesToHtml('here', [{ type: 'text_link', offset: 0, length: 4, url: 'javascript:alert(1)' }])).not.toContain('<a');
  });
});
