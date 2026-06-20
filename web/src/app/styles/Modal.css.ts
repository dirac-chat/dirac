import { style } from '@vanilla-extract/css';

export const ModalWide = style({
  minWidth: '85vw',
  minHeight: '90vh',
  '@media': {
    '(max-width: 750px), (hover: none), (pointer: coarse)': {
      width: '100vw',
      maxWidth: '100vw',
      minWidth: '100vw',
    },
  },
});

// Edge-to-edge viewer that fills the whole overlay (which is itself inset:0 of
// the viewport). Used on mobile so a media viewer reads as a full view laid on
// top, not a centered modal — there is no surrounding scrim border to tap, so
// you can't accidentally dismiss it by touching near the edges.
//
// The overlay portals into a static container, so inset:0 resolves against the
// viewport — i.e. it sits *under* the Android status/navigation bars. Inset the
// content by the safe-area insets (box-sizing is border-box globally, so this
// shrinks the content box) so the viewer chrome stays clear of the system bars.
// The padded strips show the modal surface, blending with the viewer header.
export const ModalFullScreen = style({
  width: '100%',
  height: '100%',
  minWidth: '100%',
  maxWidth: '100%',
  minHeight: '100%',
  maxHeight: '100%',
  borderRadius: 0,
  paddingTop: 'env(safe-area-inset-top, 0px)',
  paddingBottom: 'env(safe-area-inset-bottom, 0px)',
  paddingLeft: 'env(safe-area-inset-left, 0px)',
  paddingRight: 'env(safe-area-inset-right, 0px)',
});
