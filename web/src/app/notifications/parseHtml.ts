import { ChildNode, Element, isTag, isText } from 'domhandler';
import { htmlToDOM } from 'html-react-parser';

const TABLE_CHILDREN = new Set(['caption', 'colgroup', 'thead', 'tbody', 'tfoot', 'tr']);
const TABLE_SECTION_CHILDREN = new Set(['tr']);
const TABLE_ROW_CHILDREN = new Set(['td', 'th']);

const allowedTableChildren = (tagName: string): Set<string> | undefined => {
  if (tagName === 'table') return TABLE_CHILDREN;
  if (tagName === 'thead' || tagName === 'tbody' || tagName === 'tfoot') {
    return TABLE_SECTION_CHILDREN;
  }
  if (tagName === 'tr') return TABLE_ROW_CHILDREN;
  return undefined;
};

/**
 * In browsers `htmlToDOM` uses `template.innerHTML`, which already performs
 * HTML5 table foster parenting. In non-DOM runtimes (Node tests, workers) it
 * falls back to `htmlparser2`, which leaves stray text/elements inside table
 * containers; hoist them before the enclosing `<table>` so text boundaries
 * match the renderer.
 */
const repairTableFosterParenting = (nodes: ChildNode[]): ChildNode[] => {
  const hoistFrom = (container: Element, fostered: ChildNode[]): void => {
    const allowed = allowedTableChildren(container.name);
    if (!allowed) return;
    const kept: ChildNode[] = [];
    container.children.forEach((child) => {
      if (isTag(child)) {
        if (allowed.has(child.name)) {
          if (
            child.name === 'thead' ||
            child.name === 'tbody' ||
            child.name === 'tfoot' ||
            child.name === 'tr'
          ) {
            hoistFrom(child, fostered);
          } else {
            // eslint-disable-next-line no-param-reassign
            child.children = repairTableFosterParenting(child.children);
          }
          kept.push(child);
        } else {
          fostered.push(...repairTableFosterParenting([child]));
        }
      } else if (isText(child)) {
        if (/^\s*$/.test(child.data)) kept.push(child);
        else fostered.push(child);
      } else {
        kept.push(child);
      }
    });
    // eslint-disable-next-line no-param-reassign
    container.children = kept;
  };

  const out: ChildNode[] = [];
  nodes.forEach((node) => {
    if (isTag(node) && node.name === 'table') {
      const fostered: ChildNode[] = [];
      hoistFrom(node, fostered);
      out.push(...fostered, node);
    } else if (isTag(node)) {
      // eslint-disable-next-line no-param-reassign
      node.children = repairTableFosterParenting(node.children);
      out.push(node);
    } else {
      out.push(node);
    }
  });
  return out;
};

// Match the renderer's template.innerHTML parsing, including HTML5 table repair,
// without depending on a document/window in non-DOM runtimes.
export const parseNotificationHtml = (html: string): ChildNode[] => {
  const nodes = htmlToDOM(html) as ChildNode[];
  return typeof document === 'undefined' ? repairTableFosterParenting(nodes) : nodes;
};
