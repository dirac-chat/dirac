// The box that invites people, as a suite works it: the field for a name or an
// address, and an invitation sent from it.

/** The field of the open box. */
export const inviteField = (page) =>
  page.getByRole('dialog', { name: 'Invite people' }).getByRole('combobox');

/** Picks someone by their whole address, whoever it is. */
export const pickByAddress = async (field, userId) => {
  await field.fill(userId);
  await field.press('Enter');
};

/** Invites someone from the open box, which stays open. */
export const invitePerson = async (page, userId, reason) => {
  await pickByAddress(inviteField(page), userId);
  const box = page.getByRole('dialog', { name: 'Invite people' });
  if (reason) await box.getByPlaceholder('Reason (optional)').fill(reason);
  await box.getByRole('button', { name: 'Invite', exact: true }).click();
};
