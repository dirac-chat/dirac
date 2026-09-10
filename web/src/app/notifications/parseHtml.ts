import { parseFragment } from 'parse5';
import { adapter } from 'parse5-htmlparser2-tree-adapter';

// Match the renderer's template.innerHTML parsing, including HTML5 table repair,
// without depending on a document/window that is unavailable in index workers.
export const parseNotificationHtml = (html: string) =>
  parseFragment(html, { treeAdapter: adapter }).children;
