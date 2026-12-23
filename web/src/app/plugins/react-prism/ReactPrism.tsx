import parse, { Text as DomText } from 'html-react-parser';
import React, {
  ComponentProps,
  MutableRefObject,
  ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import Prism from 'prismjs';
import { NotificationText } from '../../components/NotificationText';
import { CodePart, colorsFile, colorsPart } from './colorLimit';
import { createPrismLoader, isPrismLanguageLoaded } from './prismLoader';

import './ReactPrism.css';
// using classNames .dark-theme and .light-theme from ReactPrism.css

const prismComponentModules = import.meta.glob([
  '/node_modules/prismjs/components/prism-*.js',
  '!/node_modules/prismjs/components/prism-*.min.js',
  '!/node_modules/prismjs/components/prism-core.js',
]);

const loadPrismLanguage = createPrismLoader((id) =>
  prismComponentModules[`/node_modules/prismjs/components/prism-${id}.js`]?.()
);

const getElementLanguage = (el: HTMLElement): string | undefined => {
  const host = el.closest('[class*="language-"], [class*="lang-"]');
  const match = host?.className.match(/\b(?:language|lang)-([\w-]+)\b/i);
  return match?.[1];
};

export default function ReactPrism({
  children,
}: {
  children: (ref: MutableRefObject<null>) => ReactNode;
}) {
  const codeRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const el = codeRef.current;
    if (!el) return undefined;
    const lang = getElementLanguage(el);
    if (lang && !colorsFile(lang, el.textContent ?? '')) return undefined;
    const known = !lang || lang === 'none' || Prism.languages[lang];
    if (known) Prism.highlightElement(el);
    if (!lang || lang === 'none' || isPrismLanguageLoaded(lang)) return undefined;
    let cancelled = false;
    loadPrismLanguage(lang).then(() => {
      if (!cancelled && codeRef.current) Prism.highlightElement(codeRef.current);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return <>{children(codeRef as MutableRefObject<null>)}</>;
}

/** Render syntax and notification emphasis together without mutating React-owned text. */
export function NotificationPrism({
  code,
  parts,
  index,
  codeProps,
  renderText,
  highlightRegex,
}: {
  code: string;
  /** The code blocks of the message, and which of them this is. */
  parts: CodePart[];
  index: number;
  codeProps: ComponentProps<'code'>;
  renderText: (text: string) => ReactNode;
  highlightRegex?: RegExp;
}) {
  const written = codeProps.className?.replace(/^language-/, '') ?? '';
  const language = colorsPart(parts, index) ? written : '';
  const [grammarReady, setGrammarReady] = useState(0);

  useEffect(() => {
    if (!language || isPrismLanguageLoaded(language)) return undefined;
    let cancelled = false;
    loadPrismLanguage(language).then((loaded) => {
      if (!cancelled && loaded) setGrammarReady((n) => n + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [language]);

  const grammar = language ? Prism.languages[language] : undefined;
  const content = useMemo(() => {
    if (!grammar) {
      return <NotificationText text={code} render={renderText} highlightRegex={highlightRegex} />;
    }
    return parse(Prism.highlight(code, grammar, language), {
      replace: (node) =>
        node instanceof DomText ? (
          <NotificationText
            text={node.data}
            node={node}
            render={renderText}
            highlightRegex={highlightRegex}
          />
        ) : undefined,
    });
    // `grammarReady`: the extras of a grammar may change it in place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, grammar, grammarReady, language, renderText, highlightRegex]);

  return <code {...codeProps}>{content}</code>;
}
