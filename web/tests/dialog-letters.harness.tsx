import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Box, Dialog, Overlay, OverlayBackdrop, configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import '../src/index.css';
import { DialogTrap } from '../src/app/components/DialogTrap';
import { OverlayCenter } from '../src/app/components/OverlayCenter';
import { PasswordInput } from '../src/app/components/password-input';

document.body.classList.add(configClass, varsClass);

type Kind = 'field' | 'filled' | 'password' | 'secret' | 'none' | 'nothing';

/** Opens a dialog of this kind after a while, as a slow page does; `nothing` opens none. */
type Open = (kind: Kind, wait: number) => void;
declare global {
  interface Window {
    openByItself: Open;
  }
}

function Field({ kind }: { kind: Kind }) {
  const [value, setValue] = useState(kind === 'filled' ? 'kept' : '');
  const [later, setLater] = useState(false);
  if (kind === 'password') return <input type="password" aria-label="In the dialog" />;
  if (kind === 'secret')
    return <PasswordInput size="400" variant="Background" aria-label="In the dialog" />;
  if (kind === 'none' && !later)
    return (
      <button type="button" onClick={() => setLater(true)}>
        Write something
      </button>
    );
  return (
    <input
      // As the app's own fields do: it takes the focus while React puts it there.
      // eslint-disable-next-line jsx-a11y/no-autofocus
      autoFocus
      aria-label="In the dialog"
      value={value}
      onChange={(evt) => setValue(evt.target.value)}
    />
  );
}

function Page() {
  const [kind, setKind] = useState<Kind>();
  const [writable, setWritable] = useState(false);
  const [sent, setSent] = useState(0);
  const timer = useRef(0);
  const open: Open = (next, wait) => {
    // The item of a menu that closes is gone, and nothing has the focus.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    if (next !== 'nothing') timer.current = window.setTimeout(() => setKind(next), wait);
  };
  useEffect(() => {
    window.openByItself = open;
    return () => window.clearTimeout(timer.current);
  }, []);
  return (
    <Box direction="Column" gap="400" style={{ padding: 40 }}>
      {(['field', 'filled', 'password', 'secret', 'none', 'nothing'] as const).map((name) => (
        <button
          key={name}
          type="button"
          onClick={() =>
            open(name, Number(new URLSearchParams(window.location.search).get('wait')))
          }
        >
          {`Open ${name}`}
        </button>
      ))}
      <textarea aria-label="Beside" />
      <div
        role="textbox"
        aria-label="Read only"
        contentEditable={writable}
        suppressContentEditableWarning
        tabIndex={writable ? 0 : undefined}
        style={{ minHeight: 20 }}
      />
      <button type="button" onClick={() => setWritable(true)}>
        Let write
      </button>
      <p>Only words</p>
      <output aria-label="Sent">{sent}</output>
      <Overlay open={!!kind} backdrop={<OverlayBackdrop />}>
        <OverlayCenter>
          <DialogTrap requestClose={() => setKind(undefined)}>
            <Dialog variant="Surface" aria-label="Asked for" style={{ padding: 20 }}>
              <form
                onSubmit={(evt) => {
                  evt.preventDefault();
                  setSent((times) => times + 1);
                }}
              >
                {kind && <Field kind={kind} />}
              </form>
            </Dialog>
          </DialogTrap>
        </OverlayCenter>
      </Overlay>
    </Box>
  );
}

createRoot(document.getElementById('root') as HTMLElement).render(<Page />);
