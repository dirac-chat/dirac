/** What is on in a call: the same three a call can begin with. */
export class CallControlState {
  readonly microphone: boolean;

  readonly video: boolean;

  readonly sound: boolean;

  constructor(microphone: boolean, video: boolean, sound: boolean) {
    this.microphone = microphone;
    this.video = video;
    this.sound = sound;
  }
}
