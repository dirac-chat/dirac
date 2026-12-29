// The row that holds link previews and pictures, with plain cards of a given
// size in a message 500 pixels wide. The suite (`preview-strip.browser.mjs`)
// gives it other cards, and makes one wider as a picture does that names no
// size.
import React, { useState } from 'react';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { UrlPreviewHolder } from '../src/app/components/url-preview';

type CardOf = { name: string; width: number; height?: number };

const root = createRoot(document.getElementById('root')!);
document.documentElement.classList.add(configClass, varsClass);

let mounts: string[] = [];

function Card({ name, width, height = 80 }: CardOf) {
  useState(() => mounts.push(name));
  return (
    <div data-card={name} style={{ width, height, flexShrink: 0, background: 'slategray' }}>
      {name}
    </div>
  );
}

const card = (name: string) => document.querySelector<HTMLElement>(`[data-card="${name}"]`)!;
/** What scrolls in the row. */
const strip = () => card('one').parentElement!.parentElement!;

const api = {
  show(cards: CardOf[], wrap = false) {
    mounts = [];
    flushSync(() =>
      root.render(
        <div style={{ width: 500, margin: 40 }}>
          <UrlPreviewHolder data-testid="row" wrap={wrap}>
            {cards.map((one) => (
              <Card key={one.name} {...one} />
            ))}
          </UrlPreviewHolder>
          <div data-testid="below">Below</div>
        </div>
      )
    );
  },
  /** One gets wider by itself, as a picture does once it has loaded. */
  widen(name: string, width: number) {
    card(name).style.width = `${width}px`;
  },
  /** Which cards were mounted by the last `show`. */
  mounted: () => mounts,
  at: () => Math.round(strip().scrollLeft),
  end: () => strip().scrollWidth - strip().clientWidth,
  scrollTo: (left: number) => strip().scrollTo({ left, behavior: 'instant' }),
  below: () => document.querySelector('[data-testid="below"]')!.getBoundingClientRect().top,
};

declare global {
  interface Window {
    previewStrip: typeof api;
  }
}
window.previewStrip = api;
