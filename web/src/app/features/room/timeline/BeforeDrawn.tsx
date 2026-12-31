import { Component } from 'react';

type BeforeDrawnProps = {
  /** Has to be another object or function at each drawing that is to be told of. */
  act: () => void;
};

/** Acts right before what was rendered with it changes the page, which then still shows the last. */
export class BeforeDrawn extends Component<BeforeDrawnProps> {
  getSnapshotBeforeUpdate() {
    const { act } = this.props;
    act();
    return null;
  }

  // Without it React does not ask for the snapshot.
  // eslint-disable-next-line class-methods-use-this
  componentDidUpdate() {}

  render() {
    return null;
  }
}
