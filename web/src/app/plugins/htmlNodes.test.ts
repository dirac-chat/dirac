import test from 'node:test';
import assert from 'node:assert/strict';
import parse, { DOMNode, Element } from 'html-react-parser';
import { codeBlockAttribs, extractTextFromChildren, spoilerReason } from './htmlNodes';

/** Every node, as the parser hands it to `replace` while rendering `html`. */
const replaced = (html: string): DOMNode[] => {
  const nodes: DOMNode[] = [];
  parse(html, {
    replace: (node) => {
      nodes.push(node);
      return undefined;
    },
  });
  return nodes;
};

const children = (html: string, name: string) => {
  const node = replaced(html).find((n) => n instanceof Element && n.name === name);
  assert.ok(node instanceof Element, `a ${name} element reaches replace`);
  return node.children;
};

test("a code block's text keeps its line breaks and nested text", () => {
  assert.equal(
    extractTextFromChildren(
      children('<pre><code>let a;<br>a <b>+=</b> 1<br/><span>done</span></code></pre>', 'pre')
    ),
    'let a;\na += 1\ndone'
  );
});

test("a code block's language comes from its code element", () => {
  assert.deepEqual(
    codeBlockAttribs(
      children('<pre><code class="language-js" data-label="Example">x</code></pre>', 'pre')
    ),
    { class: 'language-js', 'data-label': 'Example' }
  );
  assert.equal(codeBlockAttribs(children('<pre>plain</pre>', 'pre')), undefined);
  assert.equal(codeBlockAttribs(children('<pre><b>x</b></pre>', 'pre')), undefined);
});

test('a spoiler span gives its reason, other nodes none', () => {
  const [withReason] = replaced('<span data-mx-spoiler="the plot">x</span>');
  const [withoutReason] = replaced('<span data-mx-spoiler>x</span>');
  const [plainSpan, text] = replaced('<span>x</span>');
  assert.equal(spoilerReason(withReason), 'the plot');
  assert.equal(spoilerReason(withoutReason), '');
  assert.equal(spoilerReason(plainSpan), undefined);
  assert.equal(text.type, 'text');
  assert.equal(spoilerReason(text), undefined);
});
