/** Where the pack of a room is written. */
export class PackAddress {
  roomId: string;

  stateKey: string;

  constructor(roomId: string, stateKey: string) {
    this.roomId = roomId;
    this.stateKey = stateKey;
  }
}
