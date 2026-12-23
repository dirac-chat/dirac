/** What Element Call is opened for; `voice` begins without the camera, `dm` rings. */
export enum ElementCallIntent {
  StartCall = 'start_call',
  JoinExisting = 'join_existing',
  StartCallVoice = 'start_call_voice',
  JoinExistingVoice = 'join_existing_voice',
  StartCallDM = 'start_call_dm',
  JoinExistingDM = 'join_existing_dm',
  StartCallDMVoice = 'start_call_dm_voice',
  JoinExistingDMVoice = 'join_existing_dm_voice',
}

/** The microphone and the camera in `io.element.device_mute`; one left out is not meant. */
export type ElementMediaStatePayload = {
  audio_enabled?: boolean;
  video_enabled?: boolean;
};

/** The request in which Element Call reports them. */
export type ElementMediaStateDetail = {
  data: ElementMediaStatePayload;
};
