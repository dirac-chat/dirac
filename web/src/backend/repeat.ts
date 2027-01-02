import type { Commands } from './protocol.gen';

/**
 * What may become of a command the backend was given but had not answered
 * when it stopped (a tab moved to a newer build's workers, see
 * `WebTransport.moveTo`):
 *
 * - `read`: it changes nothing; it is asked again.
 * - `repeat`: done twice, it leaves things as done once (it sets a value,
 *   names what it does with an ID the backend or the homeserver
 *   recognizes, or was made to be asked again); it is asked again.
 * - `once`: done twice it would do something twice, undo itself, or fail
 *   for having been done; the caller is told that it may or may not have
 *   been done.
 *
 * A function decides by the command's parameters.
 */
export type Repeat = 'read' | 'repeat' | 'once';

type Rule<M extends keyof Commands> = Repeat | ((params: Commands[M]['params']) => Repeat);

/** Queued under the caller's transaction ID: queued again, it is not queued twice. */
const byTransaction = (params: { txnId?: string }): Repeat => (params.txnId ? 'repeat' : 'once');

/**
 * Every command of the protocol. The type makes a new command fail the
 * type check until it is classified here, and `repeat.test.ts` compares
 * this with the protocol's list.
 */
export const REPEAT: { [M in keyof Commands]: Rule<M> } = {
  'app.hello': 'read',
  'app.state': 'read',
  'app.dismissSessionsLeft': 'repeat',
  // Forgetting what was already forgotten changes nothing.
  'app.dismissRetired': 'repeat',
  // A second blank login would be left behind.
  'accounts.beginLogin': 'once',
  'accounts.confirmRecovery': 'once',
  // Done once, the account is gone, and a second removal fails.
  'accounts.remove': 'once',
  'accounts.reorder': 'repeat',
  'accounts.setLabel': 'repeat',
  'accounts.setActive': 'repeat',
  'push.setToken': 'repeat',
  'storage.use': 'read',
  'prefetch.state': 'read',
  // Replaces the settings, and cleaning to a smaller size again changes nothing.
  'prefetch.setSettings': 'repeat',
  // Deleting what was pre-fetched twice leaves it deleted.
  'prefetch.clear': 'repeat',
  'auth.discover': 'read',
  // A login makes a session on the homeserver: twice, two.
  'auth.loginPassword': 'once',
  'auth.ssoUrl': 'read',
  'auth.loginToken': 'once',
  'auth.loginSso': 'once',
  'auth.loginQr': 'once',
  'auth.qrCheckCode': 'once',
  'auth.qrCancel': 'repeat',
  'auth.registerFlows': 'read',
  'auth.register': 'once',
  'auth.resetPassword': 'once',
  // The newer build finishes a logout the older one started by itself.
  'auth.logout': 'once',
  'timeline.paginate': 'read',
  'timeline.fillGap': 'read',
  'threads.more': 'read',
  'timeline.send': byTransaction,
  // Sent with a transaction ID of the backend's own making, a new one each time.
  'timeline.sendConfirmed': 'once',
  // Its files are staged again for the repeat (see `WebTransport.stage`).
  'timeline.sendAttachment': byTransaction,
  // Sent past the queue, each time anew: a second edit notifies again.
  'timeline.edit': 'once',
  'timeline.cancelEdit': 'repeat',
  // Taking back a message still queued removes it: a second time, it is
  // not found.
  'timeline.redact': 'once',
  // A toggle: a second time takes the reaction back.
  'timeline.react': 'once',
  'emoji.importUsage': 'repeat',
  'timeline.retry': 'repeat',
  // A second time would say that nothing was taken back.
  'timeline.cancel': 'once',
  // Without the event seen, it reads up to the latest there is by then.
  'timeline.markRead': (params) => (params.upTo ? 'repeat' : 'once'),
  'event.raw': 'read',
  'event.decryptionInfo': 'read',
  'event.item': 'read',
  'room.create': 'once',
  'room.join': 'repeat',
  // A second leave, kick, ban, unban, invite or forget is refused for the
  // first having been done.
  'room.leave': 'once',
  'prefetch.roomChoice': 'read',
  'prefetch.setRoomChoice': 'repeat',
  'prefetch.setLinkPreviews': 'repeat',
  'room.forget': 'once',
  'room.invite': 'once',
  'room.shareHistory': 'repeat',
  'room.kick': 'once',
  'room.ban': 'once',
  'room.unban': 'once',
  'room.setState': 'repeat',
  'room.setPinned': 'repeat',
  'room.getState': 'read',
  'room.getStates': 'read',
  'room.setTyping': 'repeat',
  // Hiding who is shown typing twice hides them once.
  'room.dropTyping': 'repeat',
  'room.prepareToEncrypt': 'repeat',
  'room.loadDeparted': 'read',
  'room.via': 'read',
  'room.eventAt': 'read',
  'room.markRead': 'once',
  'rooms.markRead': 'once',
  'notifications.list': 'read',
  'notifications.stillUnread': 'read',
  'notifications.canDeliver': 'read',
  'notifications.local': 'read',
  'notifications.setRules': 'repeat',
  'notifications.muteRoom': 'repeat',
  'notifications.setBlockedMention': 'repeat',
  'notifications.ack': 'repeat',
  'notifications.inFront': 'repeat',
  'room.mentions': 'read',
  'room.mention': 'read',
  'room.mentionNames': 'read',
  'user.namesShared': 'read',
  'room.mentionsLoaded': 'read',
  'room.stopMentions': 'repeat',
  'room.warm': 'repeat',
  'search.messages': 'read',
  'search.count': 'read',
  'search.suggest': 'read',
  'search.emoji': 'read',
  'search.message': 'read',
  'search.pickRoom': 'repeat',
  'search.forgetRoom': 'repeat',
  'search.reset': 'repeat',
  'search.setIndexing': 'repeat',
  'room.checkMembership': 'repeat',
  // A change keeps its age: told twice, the later one says the same.
  'settings.set': 'repeat',
  // What the account has by then settles a second offer.
  'settings.offer': 'repeat',
  'settings.choose': 'repeat',
  'account.setData': 'repeat',
  'account.arrange': 'repeat',
  'account.listData': 'read',
  // Asked again, it finishes a clear that stopped part way.
  'account.clearCache': 'repeat',
  // The user answered the homeserver's questions for this request alone;
  // what became of it, `account.deletionCheck` finds out.
  'account.deactivate': 'once',
  'account.deletionCheck': 'read',
  // Records a confirmed deletion and finishes it; once recorded, asked
  // again it finds the removal under way or done.
  'account.finishDeletion': 'repeat',
  // Sets what is known of a deletion on the provider's page.
  'account.notePageDeletion': 'repeat',
  'crypto.recover': 'repeat',
  // Each of these makes a new key, which the user is shown once.
  'crypto.enableRecovery': 'once',
  'crypto.resetIdentity': 'once',
  'crypto.changeRecoveryKey': 'once',
  'crypto.cancelReset': 'once',
  'crypto.stagedRecoveryKey': 'read',
  // A key kept already is kept again without a word.
  'crypto.keepRecoveryKey': 'repeat',
  'crypto.dropRecoveryKey': 'once',
  'crypto.backupDeletionPlan': 'read',
  // A second time it would say that the backup changed.
  'crypto.deleteBackup': 'once',
  // Made to be asked again after a call that failed once the backup was made.
  'crypto.setUpBackup': 'repeat',
  'crypto.backupInfo': 'read',
  'crypto.restoreBackup': 'repeat',
  'crypto.exportKeys': 'read',
  'crypto.importKeys': 'repeat',
  'devices.rename': 'repeat',
  'devices.delete': 'once',
  'devices.refresh': 'repeat',
  'devices.accountManagement': 'read',
  'devices.linkSupport': 'read',
  'devices.link': 'once',
  'devices.linkCheckCode': 'once',
  'devices.linkCancel': 'repeat',
  // A second request gives up on the first, which the other side may
  // have taken up; each step of a verification is taken once.
  'verification.request': 'once',
  'verification.requestUser': 'once',
  'crypto.requestDeviceVerification': 'once',
  'user.verification': 'read',
  'verification.accept': 'once',
  'verification.startSas': 'once',
  'verification.scan': 'once',
  'verification.confirm': 'once',
  'verification.cancel': 'once',
  // A second upload of the same file; only its address is answered.
  'media.upload': 'repeat',
  'media.cancelUpload': 'repeat',
  'profile.setDisplayName': 'repeat',
  'profile.setAvatar': 'repeat',
  'profile.refresh': 'repeat',
  'session.networkChanged': 'repeat',
  'session.syncStalls': 'read',
  'session.anyUnsent': 'read',
  // It records when the user last gave input.
  'presence.inUse': 'repeat',
  'user.rooms': 'read',
  'user.giveUpVerification': 'repeat',
  'user.ignore': 'repeat',
  'user.unignore': 'repeat',
  'homeserver.features': 'read',
  // A call ends with the connection it ran on.
  'call.fromWidget': 'once',
  'call.transports': 'read',
  'call.decline': 'once',
  'raw.request': (params) => (params.method.toUpperCase() === 'GET' ? 'read' : 'once'),
};

/** What may become of `method` with `params` (`once` for a name not in the protocol). */
export const repeatOf = (method: string, params: unknown): Repeat => {
  const rule = (REPEAT as Record<string, Rule<keyof Commands> | undefined>)[method];
  if (rule === undefined) return 'once';
  if (typeof rule === 'string') return rule;
  return (rule as (params: unknown) => Repeat)(params ?? {});
};
