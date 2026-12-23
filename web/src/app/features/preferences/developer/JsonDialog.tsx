import React, { FormEventHandler, KeyboardEvent, useMemo, useRef, useState } from 'react';
import { Box, Icons, Text, TextArea, config, toRem } from 'folds';
import type { JsonValue } from '../../../../backend/protocol.gen';
import { useTimeoutToggle } from '../../../hooks/useTimeoutToggle';
import { copyToClipboard } from '../../../utils/dom';
import { jsonMistake } from '../../../utils/jsonMistake';
import { packContentEqual } from '../../../utils/media/mergePackChanges';
import { RecoveryDialog } from '../../recovery/RecoveryDialogs';
import { Act, TextField } from '../controls';
import { EditableProvider } from '../editable';
import { Problem, useAct } from '../useAct';
import { CodeKey, codeEdit } from './codeKeys';

export type Named = { type: string; stateKey?: string };

const parsed = (text: string): { content?: JsonValue; problem?: string } => {
  try {
    const content = JSON.parse(text) as JsonValue;
    const isObject = !!content && typeof content === 'object' && !Array.isArray(content);
    return isObject ? { content } : { problem: 'It has to be an object: { … }' };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
};

/** Changes the text as typing does, so that undoing knows it. */
const editField = (field: HTMLTextAreaElement, key: CodeKey) => {
  const { from, to, put, select } = codeEdit(
    field.value,
    field.selectionStart,
    field.selectionEnd,
    key
  );
  if (put !== field.value.slice(from, to)) {
    field.setSelectionRange(from, to);
    if (put) document.execCommand('insertText', false, put);
    else document.execCommand('delete');
  }
  field.setSelectionRange(...select);
};

/**
 * The content of an event as JSON, to read, to copy and, where `onSave` is
 * given, to change. A new one is named first.
 */
export function JsonDialog({
  title,
  named,
  /** What of its name is typed here; an event that is there has one already. */
  names = [],
  content,
  save = 'Save',
  riskOf,
  onSave,
  onClose,
}: {
  title: string;
  named: Named;
  names?: (keyof Named)[];
  content: JsonValue;
  save?: string;
  /** What saving a type can do; said before it is done. */
  riskOf?: (type: string) => string | undefined;
  onSave?: (event: Named & { content: JsonValue }) => Promise<unknown>;
  onClose: () => void;
}) {
  // What is typed stays when the event changes meanwhile; what is only read follows it.
  const now = useMemo(() => JSON.stringify(content, null, 2), [content]);
  const [typed, setTyped] = useState<string>();
  const [name, setName] = useState(named);
  const [asked, setAsked] = useState(false);
  const [copied, setCopied] = useTimeoutToggle();
  const saving = useAct();
  const [told, setTold] = useState(false);
  const code = useRef<HTMLTextAreaElement>(null);
  const risk = riskOf?.(name.type.trim());
  const text = typed ?? now;
  const { content: next, problem } = parsed(text);
  const nameless = names.includes('type') && !name.type.trim();
  const submit: FormEventHandler = async (evt) => {
    evt.preventDefault();
    setAsked(true);
    if (!onSave || nameless) return;
    if (next === undefined) {
      code.current?.focus();
      const place = jsonMistake(text);
      if (place !== undefined) code.current?.setSelectionRange(place, place);
      return;
    }
    // An event that is there and stays as it is needs no new one.
    if (names.length === 0 && packContentEqual(next, content)) {
      onClose();
      return;
    }
    if (risk && !told) {
      setTold(true);
      return;
    }
    if (await saving.run(() => onSave({ ...name, type: name.type.trim(), content: next }))) {
      onClose();
    }
  };
  const editable = !!onSave && !saving.busy;
  const onKeyDown = (evt: KeyboardEvent<HTMLTextAreaElement>) => {
    const { key, shiftKey, ctrlKey, altKey, metaKey } = evt;
    if (!editable || evt.nativeEvent.isComposing || ctrlKey || altKey || metaKey) return;
    if (key !== 'Tab' && (key !== 'Enter' || shiftKey)) return;
    evt.preventDefault();
    const step = shiftKey ? 'outdent' : 'indent';
    editField(evt.currentTarget, key === 'Enter' ? 'newline' : step);
  };
  return (
    <RecoveryDialog title={title} onClose={onClose} testId="json-dialog" icon={Icons.Terminal}>
      <Box as="form" direction="Column" gap="300" onSubmit={submit}>
        {names.map((part) => (
          <Box key={part} direction="Column" gap="100">
            <Text size="L400" aria-hidden>
              {part === 'type' ? 'Type' : 'State key'}
            </Text>
            <EditableProvider value>
              <TextField
                label={part === 'type' ? 'Type' : 'State key'}
                value={name[part] ?? ''}
                placeholder={part === 'type' ? 'org.example.type' : 'Empty'}
                problem={part === 'type' && asked && nameless ? 'It needs a type.' : undefined}
                onChange={(value) => setName({ ...name, [part]: value })}
              />
            </EditableProvider>
          </Box>
        ))}
        {!names.includes('type') && (
          <Text size="T300" priority="300" style={{ overflowWrap: 'anywhere' }}>
            {named.type}
            {named.stateKey && ` · ${named.stateKey}`}
          </Text>
        )}
        <TextArea
          ref={code}
          aria-label="Content"
          aria-invalid={(asked && !!problem) || undefined}
          variant="SurfaceVariant"
          radii="400"
          rows={14}
          readOnly={!editable}
          spellCheck={false}
          autoCapitalize="off"
          value={text}
          onChange={(evt: React.ChangeEvent<HTMLTextAreaElement>) => setTyped(evt.target.value)}
          onKeyDown={onKeyDown}
          style={{
            fontFamily: 'monospace',
            fontSize: toRem(13),
            whiteSpace: 'pre',
            padding: config.space.S300,
          }}
        />
        <Problem>{asked ? problem : undefined}</Problem>
        <Problem>{told ? risk : undefined}</Problem>
        <Problem>{saving.problem}</Problem>
        <Box gap="200" justifyContent="End" wrap="Wrap">
          <Act
            onClick={async () => {
              if (await copyToClipboard(text)) setCopied();
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </Act>
          {onSave && (
            <Act submit tone={told && risk ? 'Critical' : 'Primary'} busy={saving.busy}>
              {told && risk ? 'Overwrite' : save}
            </Act>
          )}
        </Box>
      </Box>
    </RecoveryDialog>
  );
}
