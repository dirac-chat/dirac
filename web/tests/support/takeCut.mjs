/** Takes what the box shows of a square picture that was chosen, and waits until it is gone. */
export const takeCut = async (page) => {
  const box = page.getByTestId('picture-box');
  await box.getByRole('button', { name: 'Use picture', exact: true }).click();
  await box.waitFor({ state: 'detached' });
};
