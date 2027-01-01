import type { Descendant } from 'slate';
import {
  customHtmlEqualsPlainText,
  toMatrixCustomHTML,
  toPlainText,
  trimCustomHtml,
} from './output';

/** The two texts a document is sent as, the plain and the formatted one. */
export const textsOf = (
  document: Descendant[],
  isMarkdown: boolean
): { plain: string; html: string } => ({
  plain: toPlainText(document, isMarkdown).trim(),
  html: trimCustomHtml(
    toMatrixCustomHTML(document, {
      allowTextFormatting: true,
      allowBlockMarkdown: isMarkdown,
      allowInlineMarkdown: isMarkdown,
    })
  ),
});

/** What a content with a formatted text has beside its plain one. */
export const formattedAs = (html: string) => ({
  format: 'org.matrix.custom.html',
  formatted_body: html,
});

/** The same, but nothing where the formatted text says no more than the plain one. */
export const formattedIfMore = (html: string, plain: string) =>
  customHtmlEqualsPlainText(html, plain) ? undefined : formattedAs(html);
