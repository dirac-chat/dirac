import { useAtom } from 'jotai';
import { VideoVolume, videoVolumeAtom } from '../videoVolume';

export const useVideoVolume = (): [VideoVolume, (volume: VideoVolume) => void] =>
  useAtom(videoVolumeAtom);
