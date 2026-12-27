/**
 * Claude's markdown as HTML for the web app.
 *
 * Made here and not in the browser, so that opening a thread is only putting
 * ready HTML in the page. Built from the parsed tree, with every piece of text
 * escaped and HTML in the markdown shown as the text it is, so what a
 * transcript holds can't add anything to the page: it can carry web pages and
 * files that Claude read.
 */

import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import type { Nodes, Parents, Table } from 'mdast';

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** A link's address, if it is one that is fine to open from the page. */
function safeHref(url: string): string | undefined {
  try {
    return ['http:', 'https:', 'mailto:'].includes(new URL(url).protocol) ? url : undefined;
  } catch {
    // Relative: a path in the project, which leads nowhere from here.
    return undefined;
  }
}

function children(node: Parents): string {
  return node.children.map((child) => render(child as Nodes)).join('');
}

function link(url: string, inner: string): string {
  const href = safeHref(url);
  return href
    ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>`
    : `<span class="path" title="${escapeHtml(url)}">${inner}</span>`;
}

function table(node: Table): string {
  const rows = node.children.map((row, r) => {
    const cells = row.children.map((cell, c) => {
      const tag = r === 0 ? 'th' : 'td';
      const align = node.align?.[c];
      return `<${tag}${align ? ` class="${align}"` : ''}>${children(cell)}</${tag}>`;
    });
    return `<tr>${cells.join('')}</tr>`;
  });
  return `<div class="table"><table>${rows.join('')}</table></div>`;
}

function render(node: Nodes): string {
  switch (node.type) {
    case 'text': return escapeHtml(node.value);
    case 'html': return escapeHtml(node.value);
    case 'inlineCode': return `<code>${escapeHtml(node.value)}</code>`;
    case 'code': return `<pre><code>${escapeHtml(node.value)}</code></pre>`;
    case 'paragraph': return `<p>${children(node)}</p>`;
    // The page has its own headings, so a reply's start two levels down.
    case 'heading': return `<h${Math.min(6, node.depth + 2)}>${children(node)}</h${Math.min(6, node.depth + 2)}>`;
    case 'strong': return `<strong>${children(node)}</strong>`;
    case 'emphasis': return `<em>${children(node)}</em>`;
    case 'delete': return `<del>${children(node)}</del>`;
    case 'blockquote': return `<blockquote>${children(node)}</blockquote>`;
    case 'break': return '<br>';
    case 'thematicBreak': return '<hr>';
    case 'link': return link(node.url, children(node));
    case 'image': return link(node.url, escapeHtml(node.alt || node.url));
    case 'list': return node.ordered
      ? `<ol${node.start && node.start !== 1 ? ` start="${Number(node.start)}"` : ''}>${children(node)}</ol>`
      : `<ul>${children(node)}</ul>`;
    case 'listItem': {
      const box = typeof node.checked === 'boolean' ? `<span class="box">${node.checked ? '☑' : '☐'}</span> ` : '';
      // One paragraph in a tight list is just the item's text.
      const [only] = node.children;
      const inner = node.children.length > 0 && only.type === 'paragraph' && !node.spread
        ? children(only) + node.children.slice(1).map((child) => render(child)).join('')
        : children(node);
      return `<li>${box}${inner}</li>`;
    }
    case 'table': return table(node);
    default:
      if ('children' in node) return children(node as Parents);
      return 'value' in node && typeof node.value === 'string' ? escapeHtml(node.value) : '';
  }
}

export function markdownToHtml(markdown: string): string {
  try {
    return render(fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }));
  } catch {
    return plainToHtml(markdown);
  }
}

/** Text as it was typed, with its line breaks. The page keeps them (`white-space`). */
export function plainToHtml(text: string): string {
  return `<p class="plain">${escapeHtml(text)}</p>`;
}
