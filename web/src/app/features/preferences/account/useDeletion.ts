import { useEffect, useState } from 'react';
import { useAccount, useCommand, useSignIn, useStreamItems } from '../../../../backend/hooks';
import { useUia } from '../../../components/uia';
import { useAct } from '../useAct';
import { Step, nothingSent, shownStep, stepOfAnswer, stepOfLook } from './deletion';

/** Deletes the account of this page on its homeserver, and says how that stands. */
export const useDeletion = () => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  // It belongs to this sign-in: another one of the same account has its own.
  const noted = useStreamItems('accounts', {}, undefined).find(
    (one) => one.account === account && one.signIn === signIn
  )?.deletion;
  const { question, run } = useUia();
  const sending = useAct();
  const looking = useAct();
  const [own, setOwn] = useState<Step>();
  const [wasNoted, setWasNoted] = useState(false);
  const [justOver, setJustOver] = useState(false);

  useEffect(() => {
    if (noted) setWasNoted(true);
    if (noted !== 'underWay') setJustOver(false);
  }, [noted]);

  const look = () =>
    looking.run(async () => {
      const found = await command('account.deletionCheck', {}).catch(() => 'unreachable' as const);
      setOwn(stepOfLook(found));
    });
  const send = async (erase: boolean) => {
    let lost = false;
    await sending.run(async () => {
      setOwn(undefined);
      setWasNoted(false);
      setJustOver(true);
      try {
        const answer = await run((onAsk) => command('account.deactivate', { erase }, { onAsk }));
        // Given up at the homeserver's question: nothing was asked for.
        if (answer) setOwn(stepOfAnswer(answer));
      } catch (error) {
        if (!nothingSent(error)) {
          lost = true;
          setOwn({ t: 'notKnown' });
        } else {
          // Another window's: what is noted says so.
          setJustOver(false);
          throw error;
        }
      }
    });
    // This window stopped waiting, but the homeserver may still be at it:
    // then it must not be asked a second time.
    if (lost) await look();
  };
  const finish = () =>
    looking.run(async () => setOwn(stepOfAnswer(await command('account.finishDeletion', {}))));
  const askAgain = () => {
    sending.clear();
    setJustOver(false);
    setOwn({ t: 'ask' });
  };

  return {
    step: shownStep({ own, noted, sending: sending.busy, wasNoted, justOver }),
    /** The provider's page was opened before. */
    opened: noted === 'onProviderPage',
    question,
    sending,
    looking,
    send,
    look,
    finish,
    askAgain,
  };
};
