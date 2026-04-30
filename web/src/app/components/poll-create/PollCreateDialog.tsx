import React, { useState } from 'react';
import { MatrixClient } from 'matrix-js-sdk';
import { M_POLL_START, M_POLL_KIND_DISCLOSED } from 'matrix-js-sdk/lib/@types/polls';
import { M_TEXT } from 'matrix-js-sdk/lib/@types/extensible_events';
import {
  Box,
  Text,
  Icon,
  IconButton,
  Icons,
  Dialog,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  config,
  color,
} from 'folds';
import FocusTrap from 'focus-trap-react';
import { stopPropagation } from '../../utils/keyboard';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';

type PollCreateDialogProps = {
  roomId: string;
  mx: MatrixClient;
  onClose: () => void;
};

export function PollCreateDialog({ roomId, mx, onClose }: PollCreateDialogProps) {
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState(['', '']);
  const [multiAnswer, setMultiAnswer] = useState(false);
  const [sending, setSending] = useState(false);
  useModalHistoryClose('poll-create', onClose);

  const addOption = () => {
    if (options.length >= 20) return;
    setOptions([...options, '']);
  };

  const removeOption = (index: number) => {
    if (options.length <= 2) return;
    setOptions(options.filter((_, i) => i !== index));
  };

  const updateOption = (index: number, value: string) => {
    const newOptions = [...options];
    newOptions[index] = value;
    setOptions(newOptions);
  };

  const canSubmit =
    question.trim() !== '' &&
    options.filter((o) => o.trim() !== '').length >= 2 &&
    !sending;

  const handleSubmit = async () => {
    if (!canSubmit) return;

    const filledOptions = options.filter((o) => o.trim() !== '');
    const answers = filledOptions.map((text, i) => ({
      id: `${i + 1}`,
      [M_TEXT.name]: text.trim(),
    }));

    const fallbackText = `${question.trim()}\n${filledOptions.map((o, i) => `${i}. ${o.trim()}`).join('\n')}`;

    const content = {
      [M_POLL_START.name]: {
        question: {
          [M_TEXT.name]: question.trim(),
          body: question.trim(),
          msgtype: 'm.text',
        },
        kind: M_POLL_KIND_DISCLOSED.name,
        max_selections: multiAnswer ? filledOptions.length : 1,
        answers,
      },
      [M_TEXT.name]: fallbackText,
      body: fallbackText,
      msgtype: 'm.text',
    };

    setSending(true);
    try {
      await mx.sendEvent(roomId, M_POLL_START.name as any, content);
      onClose();
    } catch {
      setSending(false);
    }
  };

  const inputStyle: React.CSSProperties = {
    width: '100%',
    padding: `${config.space.S200} ${config.space.S300}`,
    borderRadius: config.radii.R300,
    border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
    backgroundColor: color.SurfaceVariant.Container,
    color: 'inherit',
    fontSize: '0.875rem',
    fontFamily: 'inherit',
    outline: 'none',
    boxSizing: 'border-box',
  };

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: onClose,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog style={{ width: '420px', maxHeight: '80vh', overflow: 'auto' }}>
            <Box direction="Column" gap="300" style={{ padding: config.space.S400 }}>
              <Box direction="Row" justifyContent="SpaceBetween" alignItems="Center">
                <Text size="H4">
                  <b>Create Poll</b>
                </Text>
                <IconButton size="300" radii="300" onClick={onClose}>
                  <Icon src={Icons.Cross} />
                </IconButton>
              </Box>

              <Box direction="Column" gap="100">
                <Text size="T200" priority="300">
                  Question
                </Text>
                <input
                  type="text"
                  placeholder="Ask a question..."
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  style={inputStyle}
                  autoFocus
                />
              </Box>

              <Box direction="Column" gap="100">
                <Text size="T200" priority="300">
                  Options
                </Text>
                {options.map((option, index) => (
                  <Box key={index} direction="Row" gap="100" alignItems="Center">
                    <input
                      type="text"
                      placeholder={`Option ${index + 1}`}
                      value={option}
                      onChange={(e) => updateOption(index, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          if (index === options.length - 1) {
                            addOption();
                          }
                        }
                      }}
                      style={{ ...inputStyle, flexGrow: 1 }}
                    />
                    {options.length > 2 && (
                      <IconButton
                        size="300"
                        radii="300"
                        onClick={() => removeOption(index)}
                      >
                        <Icon src={Icons.Cross} size="50" />
                      </IconButton>
                    )}
                  </Box>
                ))}
                {options.length < 20 && (
                  <Box
                    onClick={addOption}
                    style={{
                      cursor: 'pointer',
                      padding: `${config.space.S100} ${config.space.S300}`,
                    }}
                  >
                    <Text size="T200" style={{ color: color.Primary.Main }}>
                      + Add option
                    </Text>
                  </Box>
                )}
              </Box>

              <Box
                direction="Row"
                gap="200"
                alignItems="Center"
                onClick={() => setMultiAnswer(!multiAnswer)}
                style={{ cursor: 'pointer', userSelect: 'none' }}
              >
                <Box
                  alignItems="Center"
                  justifyContent="Center"
                  style={{
                    width: '16px',
                    height: '16px',
                    borderRadius: config.radii.R300,
                    border: `2px solid ${multiAnswer ? color.Primary.Main : color.SurfaceVariant.ContainerLine}`,
                    backgroundColor: multiAnswer ? color.Primary.Main : 'transparent',
                    flexShrink: 0,
                    transition: 'all 0.15s ease',
                  }}
                >
                  {multiAnswer && (
                    <Text size="T200" style={{ color: color.Primary.OnContainer, lineHeight: 1, fontSize: '11px' }}>
                      &#10003;
                    </Text>
                  )}
                </Box>
                <Text size="T300" priority="400">
                  Allow multiple answers
                </Text>
              </Box>

              <Box direction="Row" justifyContent="End" gap="200">
                <button
                  type="button"
                  onClick={onClose}
                  style={{
                    padding: `${config.space.S200} ${config.space.S400}`,
                    borderRadius: config.radii.R300,
                    border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
                    backgroundColor: 'transparent',
                    color: 'inherit',
                    cursor: 'pointer',
                    fontFamily: 'inherit',
                    fontSize: '0.875rem',
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSubmit}
                  disabled={!canSubmit}
                  style={{
                    padding: `${config.space.S200} ${config.space.S400}`,
                    borderRadius: config.radii.R300,
                    border: 'none',
                    backgroundColor: canSubmit ? color.Primary.Main : color.SurfaceVariant.ContainerActive,
                    color: canSubmit ? color.Primary.OnContainer : 'inherit',
                    cursor: canSubmit ? 'pointer' : 'default',
                    fontFamily: 'inherit',
                    fontSize: '0.875rem',
                    fontWeight: 600,
                  }}
                >
                  {sending ? 'Sending...' : 'Create Poll'}
                </button>
              </Box>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
