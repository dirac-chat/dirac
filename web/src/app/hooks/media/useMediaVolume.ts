import { useCallback, useEffect, useState } from 'react';

export type MediaVolumeData = {
  volume: number;
  mute: boolean;
};

export type MediaVolumeControl = {
  setMute: (mute: boolean) => void;
  setVolume: (volume: number) => void;
};

export const useMediaVolume = (
  getTargetElement: () => HTMLMediaElement | null
): MediaVolumeData & MediaVolumeControl => {
  const [volumeData, setVolumeData] = useState<MediaVolumeData>({
    volume: 1,
    mute: false,
  });

  const setMute = useCallback(
    (mute: boolean) => {
      const targetEl = getTargetElement();
      if (!targetEl) return;
      targetEl.muted = mute;
    },
    [getTargetElement]
  );

  const setVolume = useCallback(
    (volume: number) => {
      const targetEl = getTargetElement();
      if (!targetEl) return;
      targetEl.volume = volume;
    },
    [getTargetElement]
  );

  useEffect(() => {
    const targetEl = getTargetElement();
    const handleChange = () => {
      if (!targetEl) return;

      setVolumeData({
        mute: targetEl.muted,
        // WebKit gives 0.9 back as 0.8999999761581421, which a screen reader reads.
        volume: Math.round(targetEl.volume * 100) / 100,
      });
    };
    targetEl?.addEventListener('volumechange', handleChange);
    return () => {
      targetEl?.removeEventListener('volumechange', handleChange);
    };
  }, [getTargetElement]);

  return {
    ...volumeData,
    setMute,
    setVolume,
  };
};
