import { MemberPowerTag } from '../../types/matrix/room';
import { FOUNDER_TAG_COLOR } from './usePowerLevelTags';

const DEFAULT_TAG: MemberPowerTag = {
  name: 'Founder',
  color: FOUNDER_TAG_COLOR,
};

export const useRoomCreatorsTag = (): MemberPowerTag => DEFAULT_TAG;
